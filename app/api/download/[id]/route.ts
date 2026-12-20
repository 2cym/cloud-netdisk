export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";


export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, session.user.id)))
    .get();

  if (!row || !row.r2Key) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 下载必须使用文件记录里的 nodeId 定位存储节点；
  // 节点不存在 / 配置损坏时明确报错，不允许静默回退到其它桶。
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }
  const obj = await storage.getStream(row.r2Key);
  if (!obj || !obj.body) {
    return NextResponse.json({ error: "object_missing" }, { status: 404 });
  }

  const headers = new Headers();
  headers.set("Content-Type", obj.contentType ?? row.mime ?? "application/octet-stream");
  if (obj.contentLength) headers.set("Content-Length", String(obj.contentLength));
  headers.set("Content-Disposition", contentDisposition(row.name));
  headers.set("Cache-Control", "private, no-store");

  return new Response(obj.body as ReadableStream, { headers });
}

function contentDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}