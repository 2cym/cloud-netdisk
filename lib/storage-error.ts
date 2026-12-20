import { NextResponse } from "next/server";
import { storageNodeErrorPayload } from "@/lib/storage-nodes";

/**
 * 多节点路由错误 → 标准 JSON 响应。
 *
 * 用法：
 * ```ts
 * try {
 *   const storage = await getStorageForNode(db, e, row.nodeId);
 *   ...
 * } catch (err) {
 *   const resp = storageErrorResponse(err);
 *   if (resp) return resp;
 *   throw err;
 * }
 * ```
 *
 * 返回 null 表示这不是多节点路由错误（普通异常，交给上层兜底）。
 */
export function storageErrorResponse(err: unknown): NextResponse | null {
  const payload = storageNodeErrorPayload(err);
  if (!payload) return null;
  return NextResponse.json(
    {
      error: payload.error,
      message: payload.message,
      nodeId: payload.nodeId,
    },
    { status: payload.status },
  );
}
