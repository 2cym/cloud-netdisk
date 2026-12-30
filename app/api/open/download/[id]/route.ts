export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import {
  buildRangeAwareResponse,
  checkIfRange,
  parseRangeHeader,
  rangeNotSatisfiable,
} from "@/lib/download-response";
import { upstreamFailureResponse } from "@/lib/upstream-error";
import {
  DOWNLOAD_QUOTA_ERROR,
  DOWNLOAD_QUOTA_STATUS,
  expectedDownloadBytes,
  releaseDownloadQuota,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
} from "@/lib/download-quota";

/**
 * GET /api/open/download/{id}
 *
 * 开放 API（API Token 鉴权）：流式下载，透传 Range 以便客户端断点续传 / 分段读取。
 *
 * 与 Web 下载口共用同一套响应构造（lib/download-response），
 * 保证三处下载的 Range / 状态码 / 缓存头语义完全一致。
 *
 * 开放 API 的调用方是程序而非浏览器，这里**不签发**预签名直传 URL：
 * 直传会让调用方拿到一个可长期复用的 B2 凭证，绕过 API Token 的轮换与吊销。
 * 保持经服务端中转，鉴权始终生效。
 */
export async function GET(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { e, db, userId } = authz.ctx;

  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();

  if (!row || row.isFolder || !row.r2Key || row.isDeleted) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 开放 API 同样按文件自身的 nodeId 定位节点，节点异常时返回明确错误码
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }

  const range = parseRangeHeader(req.headers.get("range"));

  // 配额预扣：开放 API 的流量记在令牌所有者账号上
  const chargedBytes = expectedDownloadBytes(range, row.size);
  const reserve = await reserveDownloadQuota(
    db,
    userId,
    authz.ctx.email,
    chargedBytes,
  );
  if (!reserve.ok) {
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

  const upstream = await storage.getObject(row.r2Key, range);

  if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
    // 与主下载口同一套映射：上游拒绝/故障不能报成「文件不存在」
    await releaseDownloadQuota(db, userId, chargedBytes, reserve.day);
    return await upstreamFailureResponse(upstream);
  }

  // If-Range 前置条件：调用方续传的那份已经过期 → 412
  const precondition = checkIfRange(req, upstream);
  if (precondition) {
    await releaseDownloadQuota(db, userId, chargedBytes, reserve.day);
    return precondition;
  }

  if (upstream.status === 416) {
    await releaseDownloadQuota(db, userId, chargedBytes, reserve.day);
    return rangeNotSatisfiable(row.size, upstream);
  }

  // 兜底在 buildRangeAwareResponse 里：上游忽略了 Range（200 + 全量）时，
  // 自己裁剪出请求的那一段，避免把整份文件当成「这一段」回给客户端
  // （分段下载会拼出损坏的文件）。
  return buildRangeAwareResponse(upstream, range, row.size, {
    name: row.name,
    mime: row.mime,
  });
}
