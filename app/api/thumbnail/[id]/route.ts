export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { upstreamFailureResponse } from "@/lib/upstream-error";
import {
  DOWNLOAD_QUOTA_ERROR,
  DOWNLOAD_QUOTA_STATUS,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
} from "@/lib/download-quota";

/** 缩略图上限 512KB：200×200 JPEG 正常不超过 30KB，留足余量但不接受异常大包 */
const MAX_THUMB_BYTES = 512 * 1024;

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return {
    e,
    userId: session?.user?.id ?? null,
    email: session?.user?.email ?? null,
  };
}

export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const row = await db
    .select({ thumbnailKey: files.thumbnailKey, nodeId: files.nodeId })
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();

  if (!row?.thumbnailKey) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 缩略图与主文件同节点，直接用文件记录的 nodeId 定位
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }
  const upstream = await storage.getObject(row.thumbnailKey);
  if (!upstream.ok || !upstream.body) {
    // 缩略图缺失 → 404；上游拒绝（配额触顶）/故障 → 5xx，
    // 不能一律报「不存在」，否则配额问题会被误判成缩略图没生成。
    return await upstreamFailureResponse(upstream);
  }

  // ---- 配额扣减：缩略图也是从 B2 读对象，必须计入每日下载配额 ----
  //
  // 计量口径用上游返回的**实际长度**（content-length），而不是预扣上限：
  // 缩略图通常只有几十 KB，若按 MAX_THUMB_BYTES(512KB) 预扣，
  // 会把用户的配额用量虚高一个数量级。
  // 代价是「先取上游再判配额」，超限时上游已建立连接但 body 尚未转给客户端
  // （会 cancel 掉），浪费的上游流量极其有限，换来的是计量准确。
  const chargedBytes = Number(upstream.headers.get("content-length") || 0);
  const reserve = await reserveDownloadQuota(db, userId, email, chargedBytes);
  if (!reserve.ok) {
    await upstream.body.cancel().catch(() => {});
    return NextResponse.json(
      {
        error: DOWNLOAD_QUOTA_ERROR,
        used: reserve.used,
        quota: reserve.quota,
      },
      {
        status: DOWNLOAD_QUOTA_STATUS,
        headers: { "Retry-After": String(secondsUntilUtcMidnight()) },
      },
    );
  }

  const headers = new Headers();
  headers.set("Content-Type", "image/jpeg");
  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  // 透传上游 ETag：缩略图是「同 key 可被覆盖」的资源，
  // 带上 ETag 客户端才能在内容变化时重新拉取而不是用旧的。
  const etag = upstream.headers.get("etag");
  if (etag) headers.set("ETag", etag);
  // 缩略图内容不可变（文件名含 fileId），可长期缓存；
  // 用 private 而非 public：URL 可被猜测，避免中间缓存把私有资源缓存给他人。
  headers.set("Cache-Control", "private, max-age=31536000, immutable");

  return new Response(upstream.body, { headers });
}

export async function PUT(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const len = Number(req.headers.get("content-length") || 0);
  if (!len || len > MAX_THUMB_BYTES) {
    return NextResponse.json({ error: "invalid_size" }, { status: 413 });
  }
  if (!req.body) {
    return NextResponse.json({ error: "empty_body" }, { status: 400 });
  }

  const db = getDb(e);
  const row = await db
    .select({ id: files.id, nodeId: files.nodeId, isFolder: files.isFolder })
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();

  if (!row || row.isFolder) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 与主文件同节点，保证同一桶内可被一次读取命中；
  // 节点缺失时明确报错，绝不把缩略图写到别的桶里
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }
  const key = `thumb_${row.id}.jpg`;

  try {
    await storage.put(key, req.body, "image/jpeg", len);
  } catch (err) {
    console.error("[thumbnail] 写入失败", err);
    return NextResponse.json({ error: "storage_failed" }, { status: 502 });
  }

  await db
    .update(files)
    .set({ thumbnailKey: key })
    .where(eq(files.id, row.id))
    .run();

  return NextResponse.json({ ok: true, thumbnailKey: key });
}
