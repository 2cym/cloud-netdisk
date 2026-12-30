export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq, inArray, isNull, like } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { collectSubtree } from "@/lib/file-tree";
import {
  changedRows,
  guardedCreateInsert,
  guardedMoveUpdate,
} from "@/lib/file-move";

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

  // 原子写入：NOT EXISTS 守卫写在 INSERT 语句里，
  // 「判冲突」与「插入」由数据库在同一时刻裁决，避免先查后写的竞态。
  // 同名口径：大小写不敏感；已软删除的条目与别的用户的条目不构成冲突。
  // 守卫语句与 Web 端共用同一份定义（lib/file-move.ts），避免两处漂移。
  const id = crypto.randomUUID();
  const nowSeconds = Math.floor(Date.now() / 1000);
  const inserted = await db.run(
    guardedCreateInsert({
      id,
      userId,
      name,
      parentId,
      isFolder: true,
      createdAtSeconds: nowSeconds,
    }),
  );

  const changes = changedRows(inserted);
  if (changes === 0) {
    return NextResponse.json({ error: "name_exists" }, { status: 409 });
  }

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

/**
 * PATCH /api/open/files
 * Body: { id, name?, parentId? }
 * 重命名 / 移动（桌面端拖拽）。两个字段可同时传，按"先改名再移动"语义校验。
 *
 * 与 Web 端 `PATCH /api/files/[id]` **同一口径**：
 *   - 同名判定大小写不敏感（此前用精确匹配，`报告.txt` 与 `报告.TXT` 能共存）；
 *   - 写入用**一条条件式 UPDATE**（NOT EXISTS 守卫写在语句里），
 *     不再是「先查后写」，并发下不会出现同名条目；
 *   - 回收站里的条目不可改名/移动。
 */
export async function PATCH(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { db, userId } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    id?: string;
    name?: string;
    parentId?: string | null;
  } | null;

  const id = body?.id ?? "";
  if (!id) {
    return NextResponse.json({ error: "id_required" }, { status: 400 });
  }

  const node = await db
    .select()
    .from(files)
    .where(
      and(eq(files.id, id), eq(files.userId, userId), eq(files.isDeleted, false)),
    )
    .get();

  if (!node) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const hasName = typeof body?.name === "string";
  const hasMove = Object.prototype.hasOwnProperty.call(body ?? {}, "parentId");

  if (!hasName && !hasMove) {
    return NextResponse.json({ error: "nothing_to_update" }, { status: 400 });
  }

  const nextName = hasName ? (body!.name ?? "").trim() : node.name;
  if (!nextName) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }
  if (nextName.includes("/") || nextName.includes("\\")) {
    return NextResponse.json({ error: "invalid_name" }, { status: 400 });
  }

  const nextParentId = hasMove ? body!.parentId ?? null : node.parentId;

  // 目标目录必须存在且是文件夹
  if (nextParentId) {
    const parent = await db
      .select({ id: files.id, isFolder: files.isFolder })
      .from(files)
      .where(
        and(
          eq(files.id, nextParentId),
          eq(files.userId, userId),
          eq(files.isDeleted, false),
        ),
      )
      .get();
    if (!parent || !parent.isFolder) {
      return NextResponse.json({ error: "parent_not_found" }, { status: 404 });
    }
  }

  if (hasMove) {
    if (nextParentId === node.id) {
      return NextResponse.json({ error: "cannot_move_into_self" }, { status: 400 });
    }
    // 文件夹不能移动到自己的子孙目录，否则会形成环、整棵子树从视图中消失
    if (node.isFolder) {
      let cursor = nextParentId;
      for (let depth = 0; cursor && depth < 64; depth += 1) {
        if (cursor === node.id) {
          return NextResponse.json(
            { error: "cannot_move_into_descendant" },
            { status: 400 },
          );
        }
        const up = await db
          .select({ parentId: files.parentId })
          .from(files)
          .where(and(eq(files.id, cursor), eq(files.userId, userId)))
          .get();
        cursor = up?.parentId ?? null;
      }
    }
  }

  // 原子写入：NOT EXISTS 守卫写在 UPDATE 语句里，
  // 「判冲突」与「写入」由数据库在同一时刻裁决，避免先查后写的竞态。
  // 子查询不引用被更新的行；只用 `c.id <> ?` 排除自身。
  // 守卫语句与 Web 端共用同一份定义（lib/file-move.ts），避免两处漂移。
  const nowSeconds = Math.floor(Date.now() / 1000);
  const result = await db.run(
    guardedMoveUpdate({
      id,
      userId,
      nextName,
      nextParentId,
      updatedAtSeconds: nowSeconds,
    }),
  );

  const changes = changedRows(result);
  if (changes === 0) {
    // 守卫挡下：目标位置已有同名条目（或条目刚被别人删掉）
    const after = await db
      .select({ id: files.id, isDeleted: files.isDeleted })
      .from(files)
      .where(and(eq(files.id, id), eq(files.userId, userId)))
      .get();
    if (!after || after.isDeleted) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    return NextResponse.json({ error: "name_exists" }, { status: 409 });
  }

  return NextResponse.json({
    id: node.id,
    name: nextName,
    parentId: nextParentId,
    isFolder: node.isFolder,
  });
}
