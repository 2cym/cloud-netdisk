export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import {
  buildDownloadResponse,
  buildRangeResponseFromFullBody,
  parseRangeHeader,
  rangeNotSatisfiable,
} from "@/lib/download-response";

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
  const upstream = await storage.getObject(row.r2Key, range);

  if (upstream.status === 416) {
    return rangeNotSatisfiable(row.size, upstream);
  }
  if (!upstream.ok && upstream.status !== 206) {
    return NextResponse.json({ error: "object_missing" }, { status: 502 });
  }

  // 兜底：上游忽略了 Range（200 + 全量）→ 自己裁剪出请求的那一段，
  // 避免把整份文件当成「这一段」回给客户端（分段下载会拼出损坏的文件）。
  if (range && upstream.status === 200) {
    const total = Number(upstream.headers.get("content-length") || row.size || 0);
    const sliced = await buildRangeResponseFromFullBody(upstream, range, total, {
      name: row.name,
      mime: row.mime,
      lastModified: row.updatedAt ?? null,
    });
    if (sliced) return sliced;
    return rangeNotSatisfiable(row.size, upstream);
  }

  return buildDownloadResponse(upstream, {
    name: row.name,
    mime: row.mime,
    lastModified: row.updatedAt ?? null,
  });
}
