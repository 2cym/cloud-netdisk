import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import {
  readCookie,
  shareUnlockCookieName,
  shareUnlockProof,
} from "@/lib/share-cookie";

export const runtime = "nodejs";

export async function GET(
  req: Request,
  { params }: { params: { token: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const db = getDb(e);

  const share = await db
    .select()
    .from(shares)
    .where(eq(shares.token, params.token))
    .get();
  if (!share) {
    return NextResponse.json({ error: "share_not_found" }, { status: 404 });
  }
  const file = await db
    .select()
    .from(files)
    .where(eq(files.id, share.fileId))
    .get();
  if (!file || file.isDeleted) {
    return NextResponse.json({ error: "file_unavailable" }, { status: 404 });
  }
  if (share.expiresAt && share.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "share_expired" }, { status: 410 });
  }

  // 有密码必须解锁
  if (share.password) {
    const name = shareUnlockCookieName(params.token);
    const proof = await shareUnlockProof(params.token, share.id, e.AUTH_SECRET);
    const got = readCookie(req.headers.get("cookie"), name);
    if (got !== proof) {
      return NextResponse.json({ error: "locked" }, { status: 401 });
    }
  }

  if (!file.r2Key) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 计数：每次成功下载分享 +1
  await db
    .update(shares)
    .set({ downloadCount: (share.downloadCount ?? 0) + 1 })
    .where(eq(shares.id, share.id))
    .run()
    .catch(() => {});

  // 分享下载同样按被分享文件自身的 nodeId 定位节点
  let storage;
  try {
    storage = await getStorageForNode(db, e, file.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }
  const obj = await storage.getStream(file.r2Key);
  if (!obj || !obj.body) {
    return NextResponse.json({ error: "object_missing" }, { status: 404 });
  }

  const headers = new Headers();
  headers.set("Content-Type", obj.contentType ?? file.mime ?? "application/octet-stream");
  if (obj.contentLength) headers.set("Content-Length", String(obj.contentLength));
  headers.set("Content-Disposition", contentDisposition(file.name));
  headers.set("Cache-Control", "private, no-store");

  return new Response(obj.body as ReadableStream, { headers });
}

function contentDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}