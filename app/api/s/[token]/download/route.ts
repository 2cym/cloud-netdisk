import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import {
  buildDownloadResponse,
  buildRangeResponseFromFullBody,
  isFirstRangeSegment,
  parseRangeHeader,
  rangeNotSatisfiable,
} from "@/lib/download-response";
import {
  readCookie,
  shareUnlockCookieName,
  shareUnlockProof,
} from "@/lib/share-cookie";

export const runtime = "nodejs";

/**
 * GET /api/s/{token}/download
 *
 * 分享下载。权限语义与旧实现完全一致，未放宽：
 * - 分享必须存在、文件未删除、分享未过期（410）；
 * - 带密码的分享必须持有有效的解锁 cookie（401）。
 *
 * 优化点：
 * 1. **Range 透传**：支持断点续传与分段下载（返回 206 + Content-Range）。
 * 2. **计数口径修正**：旧实现把「每次请求」都算作一次下载，
 *    断点续传会产生多次请求从而虚增计数。现在只在「开始一次新下载」
 *    （即首个分段请求）时计数。
 * 3. **缓存**：私有文件 `private, no-store`，分享链接的响应不会被共享缓存留存。
 *
 * 注意：分享链接是公开入口，这里**不签发** B2 预签名直传 URL——
 * 那会让拿到分享链接的人拿到一个可直连 B2 的凭证，
 * 绕过分享的过期与密码校验。分享下载保持经服务端中转。
 */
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

  const range = parseRangeHeader(req.headers.get("range"));
  // 只有「整段下载的第一个分段」才计一次：
  // 没有 Range = 完整下载；Range 起点为 0（含 Bytes=0-… 这类写法）= 新下载开始。
  // 续传段（起点 > 0）与后缀区间（bytes=-N）都不再计数。
  const isFirstSegment = isFirstRangeSegment(range);

  // 分享下载同样按被分享文件自身的 nodeId 定位节点
  let storage;
  try {
    storage = await getStorageForNode(db, e, file.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }

  const upstream = await storage.getObject(file.r2Key, range);
  if (upstream.status === 416) {
    return rangeNotSatisfiable(file.size, upstream);
  }
  if (!upstream.ok && upstream.status !== 206) {
    return NextResponse.json({ error: "object_missing" }, { status: 404 });
  }

  let response: Response;
  if (range && upstream.status === 200) {
    // 兜底：上游忽略了 Range（200 + 全量）→ 自己裁剪出请求的那一段，
    // 避免把整份文件当成「这一段」回给客户端（分段下载会拼出损坏的文件）。
    const total = Number(upstream.headers.get("content-length") || file.size || 0);
    const sliced = await buildRangeResponseFromFullBody(upstream, range, total, {
      name: file.name,
      mime: file.mime,
      lastModified: file.updatedAt ?? null,
    });
    if (!sliced) return rangeNotSatisfiable(file.size, upstream);
    response = sliced;
  } else {
    response = buildDownloadResponse(upstream, {
      name: file.name,
      mime: file.mime,
      lastModified: file.updatedAt ?? null,
    });
  }

  // 计数放在上游确实返回内容之后：越界（416）或对象缺失不该被算作一次下载。
  if (isFirstSegment) {
    await countDownload(db, share);
  }

  return response;
}

/** 分享下载计数 +1（失败不影响下载本身） */
async function countDownload(
  db: ReturnType<typeof getDb>,
  share: { id: string; downloadCount?: number | null },
) {
  await db
    .update(shares)
    .set({ downloadCount: (share.downloadCount ?? 0) + 1 })
    .where(eq(shares.id, share.id))
    .run()
    .catch(() => {});
}
