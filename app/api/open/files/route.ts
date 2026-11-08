export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq, isNull, like } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";

/**
 * GET /api/open/files?parentId=&q=
 * 列出目录内容。parentId 为空表示根目录；带 q 时在整盘范围做名称模糊搜索。
 */
export async function GET(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { db, userId } = authz.ctx;

  const url = new URL(req.url);
  const parentId = url.searchParams.get("parentId");
  const q = (url.searchParams.get("q") ?? "").trim();

  const conditions = [eq(files.userId, userId), eq(files.isDeleted, false)];
  if (q) {
    conditions.push(like(files.name, `%${q}%`));
  } else if (parentId) {
    conditions.push(eq(files.parentId, parentId));
  } else {
    conditions.push(isNull(files.parentId));
  }

  const rows = await db
    .select({
      id: files.id,
      parentId: files.parentId,
      name: files.name,
      isFolder: files.isFolder,
      size: files.size,
      mime: files.mime,
      createdAt: files.createdAt,
      updatedAt: files.updatedAt,
    })
    .from(files)
    .where(and(...conditions))
    .all();

  return NextResponse.json({
    parentId: parentId ?? null,
    count: rows.length,
    files: rows.map((r) => ({
      ...r,
      createdAt: r.createdAt?.toISOString() ?? null,
      updatedAt: r.updatedAt?.toISOString() ?? null,
    })),
  });
}
