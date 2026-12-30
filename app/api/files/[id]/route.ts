export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, sql } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { collectSubtree } from "@/lib/file-tree";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";
import {
  MAX_NAME_LENGTH,
  MoveError,
  assertNoCycle,
  assertUsableParent,
  changedRows,
  guardedMoveUpdate,
  moveErrorStatus,
  validateName,
} from "@/lib/file-move";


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

export async function DELETE(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const id = params.id;
  if (!id) return NextResponse.json({ error: "id_required" }, { status: 400 });

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.userId, userId)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // 软删除：自身 + 子树统一标记，保留 B2 实体便于恢复
  const { ids } = row.isFolder
    ? await collectSubtree(db, userId, id)
    : { ids: [id] };

  const now = new Date();
  const statements = ids.map((fid) =>
    db
      .update(files)
      .set({ isDeleted: true, deletedAt: now, updatedAt: now })
      .where(and(eq(files.id, fid), eq(files.userId, userId))),
  );
  if (statements.length) await db.batch(statements as never);

  await writeAuditLog(
    e,
    { id: userId, email },
    AUDIT_ACTIONS.fileDelete,
    id,
    { name: row.name, isFolder: row.isFolder, cascaded: ids.length },
  );

  return NextResponse.json({ ok: true, trashed: ids.length });
}

/**
 * 重命名 / 移动。
 *
 * Body（两个字段可同时给，也可只给一个）：
 *   - name?: string          新的名称
 *   - parentId?: string|null 新的父目录；null 表示移到根目录
 *
 * 关键口径：
 *   1. **回收站里的条目不可改名/移动**（此前 Web 端能改，已修）；
 *   2. 同名判定**大小写不敏感**，与 WebDAV / 开放 API 一致；
 *   3. 写入用**一条条件式 UPDATE**（NOT EXISTS 守卫写在语句里），
 *      「判冲突」与「写」由数据库在同一时刻裁决，不会出现「先查后写」的竞态；
 *   4. 移动**不触碰 B2**：r2Key / nodeId 保持不变，文件仍留在它所属的节点上。
 */
export async function PATCH(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId, email } = await resolveUser();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as {
    name?: string;
    parentId?: string | null;
  } | null;

  const hasName = typeof body?.name === "string";
  const hasMove = Object.prototype.hasOwnProperty.call(body ?? {}, "parentId");
  if (!hasName && !hasMove) {
    return NextResponse.json(
      { error: "nothing_to_update", message: "没有要修改的内容" },
      { status: 400 },
    );
  }

  const db = getDb(e);

  // 取当前条目：必须存在、属于当前用户、且**不在回收站里**
  const row = await db
    .select({
      id: files.id,
      parentId: files.parentId,
      name: files.name,
      isFolder: files.isFolder,
      isDeleted: files.isDeleted,
    })
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();

  if (!row) {
    return NextResponse.json({ error: "not_found", message: "文件不存在" }, { status: 404 });
  }
  if (row.isDeleted) {
    const mapped = moveErrorStatus("deleted");
    return NextResponse.json(
      { error: mapped.error, message: mapped.message },
      { status: mapped.status },
    );
  }

  // ---- 名称 ----
  let nextName = row.name;
  if (hasName) {
    const checked = validateName(body!.name);
    if (!checked.ok) {
      const mapped = moveErrorStatus("invalid_name");
      return NextResponse.json(
        { error: mapped.error, message: checked.reason },
        { status: mapped.status },
      );
    }
    nextName = checked.name;
  }

  // ---- 目标父目录 ----
  const nextParentId = hasMove ? (body!.parentId ?? null) : row.parentId;

  try {
    if (nextParentId !== null) {
      const parent = await db
        .select({
          id: files.id,
          userId: files.userId,
          isFolder: files.isFolder,
          isDeleted: files.isDeleted,
        })
        .from(files)
        .where(eq(files.id, nextParentId))
        .get();
      assertUsableParent(nextParentId, parent, userId);
    }

    // ---- 循环检测 ----
    // 把文件夹移动到它自己或它的子孙目录会让树成环，
    // 之后任何一次「收集子树」都会无限循环。
    // 判定方式：从目标目录沿 parentId 一路向上，若经过被移动的条目本身，
    // 说明目标目录就在它的子树里。
    if (hasMove && row.isFolder && nextParentId !== null) {
      const ancestors = new Set<string>();
      let cursor: string | null = nextParentId;
      for (let depth = 0; cursor && depth < 64; depth += 1) {
        ancestors.add(cursor);
        const up: { parentId: string | null } | undefined = await db
          .select({ parentId: files.parentId })
          .from(files)
          .where(and(eq(files.id, cursor), eq(files.userId, userId)))
          .get();
        cursor = up?.parentId ?? null;
      }
      assertNoCycle(row, nextParentId, ancestors);
    }
  } catch (err) {
    if (err instanceof MoveError) {
      const mapped = moveErrorStatus(err.code);
      return NextResponse.json(
        { error: mapped.error, message: mapped.message },
        { status: mapped.status },
      );
    }
    throw err;
  }

  // ---- 原子写入 ----
  // NOT EXISTS 守卫写在 UPDATE 语句里：判冲突与写入由数据库在同一时刻完成，
  // 并发下两个同名请求只有一个能成功。
  // 守卫语句与测试共用同一份定义（lib/file-move.ts），避免两处漂移。
  const now = new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const result = await db.run(
    guardedMoveUpdate({
      id: params.id,
      userId,
      nextName,
      nextParentId,
      updatedAtSeconds: nowSeconds,
    }),
  );

  const changes = changedRows(result);

  if (changes === 0) {
    // 可能是「同名冲突」，也可能是条目在读取之后被别人删掉 / 移走。
    // 重新查一次以区分二者 —— 只有同名冲突才回 409。
    const after = await db
      .select({ id: files.id, isDeleted: files.isDeleted })
      .from(files)
      .where(and(eq(files.id, params.id), eq(files.userId, userId)))
      .get();
    if (!after || after.isDeleted) {
      const mapped = moveErrorStatus("not_found");
      return NextResponse.json(
        { error: mapped.error, message: mapped.message },
        { status: mapped.status },
      );
    }
    const mapped = moveErrorStatus("name_conflict");
    return NextResponse.json(
      { error: mapped.error, message: mapped.message },
      { status: mapped.status },
    );
  }

  // ---- 审计 ----
  const renamed = hasName && nextName !== row.name;
  const moved = hasMove && nextParentId !== row.parentId;
  if (renamed || moved) {
    await writeAuditLog(
      e,
      { id: userId, email },
      renamed && moved
        ? AUDIT_ACTIONS.fileRenameMove
        : renamed
          ? AUDIT_ACTIONS.fileRename
          : AUDIT_ACTIONS.fileMove,
      params.id,
      {
        oldName: row.name,
        newName: nextName,
        oldParentId: row.parentId,
        newParentId: nextParentId,
      },
    );
  }

  return NextResponse.json({
    ok: true,
    id: params.id,
    name: nextName,
    parentId: nextParentId,
    isFolder: row.isFolder,
    renamed,
    moved,
  });
}

/** 供前端展示名称长度上限 */
export const MAX_NAME = MAX_NAME_LENGTH;
