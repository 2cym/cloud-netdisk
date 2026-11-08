export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { collectSubtree } from "@/lib/file-tree";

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

/**
 * POST /api/open/files
 * Body: { name: string, parentId?: string | null }
 * 新建文件夹。父目录必须存在且为文件夹；同目录重名返回 409。
 */
export async function POST(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { db, userId } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    name?: string;
    parentId?: string | null;
  } | null;

  const name = (body?.name ?? "").trim();
  const parentId = body?.parentId ?? null;

  if (!name) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }
  // 名称里出现斜杠会破坏路径型客户端（WebDAV / 桌面端）的层级解析
  if (name.includes("/") || name.includes("\\")) {
    return NextResponse.json({ error: "invalid_name" }, { status: 400 });
  }

  if (parentId) {
    const parent = await db
      .select({ id: files.id, isFolder: files.isFolder })
      .from(files)
      .where(
        and(
          eq(files.id, parentId),
          eq(files.userId, userId),
          eq(files.isDeleted, false),
        ),
      )
      .get();
    if (!parent || !parent.isFolder) {
      return NextResponse.json({ error: "parent_not_found" }, { status: 404 });
    }
  }

  const dup = await db
    .select({ id: files.id })
    .from(files)
    .where(
      and(
        eq(files.userId, userId),
        eq(files.isDeleted, false),
        eq(files.name, name),
        parentId ? eq(files.parentId, parentId) : isNull(files.parentId),
      ),
    )
    .get();

  if (dup) {
    return NextResponse.json({ error: "name_exists" }, { status: 409 });
  }

  const now = new Date();
  const id = crypto.randomUUID();
  await db.insert(files).values({
    id,
    userId,
    parentId,
    name,
    isFolder: true,
    size: 0,
    createdAt: now,
    updatedAt: now,
  });

  return NextResponse.json({ id, name, parentId, isFolder: true }, { status: 201 });
}

/**
 * DELETE /api/open/files?id=xxx
 * 软删除到回收站；文件夹会连同整棵子树一起标记，与 Web 端行为一致。
 */
export async function DELETE(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { db, userId } = authz.ctx;

  const url = new URL(req.url);
  let id = url.searchParams.get("id") ?? "";

  if (!id) {
    const body = (await req.json().catch(() => null)) as { id?: string } | null;
    id = body?.id ?? "";
  }
  if (!id) {
    return NextResponse.json({ error: "id_required" }, { status: 400 });
  }

  const node = await db
    .select({ id: files.id, isFolder: files.isFolder })
    .from(files)
    .where(
      and(eq(files.id, id), eq(files.userId, userId), eq(files.isDeleted, false)),
    )
    .get();

  if (!node) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const { ids } = node.isFolder
    ? await collectSubtree(db, userId, node.id)
    : { ids: [node.id] };

  const now = new Date();
  // D1 单语句参数上限 100，分批更新
  for (let i = 0; i < ids.length; i += 50) {
    await db
      .update(files)
      .set({ isDeleted: true, deletedAt: now, updatedAt: now })
      .where(and(eq(files.userId, userId), inArray(files.id, ids.slice(i, i + 50))))
      .run();
  }

  return NextResponse.json({ ok: true, deleted: ids.length });
}
