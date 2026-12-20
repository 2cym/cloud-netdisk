export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";

/**
 * GET /api/open/download/{id}
 * 流式下载，透传 Range 以便客户端断点续传 / 分段读取。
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
  const upstream = await storage.getObject(row.r2Key, req.headers.get("range"));

  if (!upstream.ok && upstream.status !== 206) {
    return NextResponse.json({ error: "object_missing" }, { status: 502 });
  }

  const headers = new Headers();
  headers.set(
    "Content-Type",
    row.mime || upstream.headers.get("content-type") || "application/octet-stream",
  );
  headers.set("Accept-Ranges", "bytes");
  headers.set("Last-Modified", (row.updatedAt ?? new Date()).toUTCString());
  headers.set(
    "Content-Disposition",
    `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`,
  );

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);

  return new Response(upstream.body, { status: upstream.status, headers });
}
