export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { collectSubtree } from "@/lib/file-tree";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";
import {
  MAX_BATCH_SIZE,
  batchErrorStatus,
  parseBatchIds,
  selectTopLevelEntries,
  summarizeBatch,
  type BatchItemResult,
} from "@/lib/file-batch";
import {
  MoveError,
  assertNoCycle,
  assertUsableParent,
  changedRows,
  guardedMoveBuilder,
} from "@/lib/file-move";

/**
 * POST /api/files/batch
 *
 * 批量移动 / 批量删除（软删除到回收站）。
 *
 * Body：
 *   - action: "move" | "delete"
 *   - ids: string[]                     要处理的条目
 *   - targetParentId?: string | null     action=move 时的目标目录
 *
 * 返回：逐项结果（成功/失败各自带原因）+ 汇总。
 *
 * 【为什么逐项结果而不是全有全无】
 *   批量操作里单个条目失败（同名冲突、成环）不该让其余条目一起失败 ——
 *   用户选了 20 个文件，1 个撞名就整批回滚是糟糕的体验。
 *   所以返回 `results` 数组逐项说明，前端据此提示「19 个成功，1 个失败」。
 *
 * 【为什么必须逐条执行】
 *   见 lib/file-batch.ts 顶部注释与 .audit/phase4/batch-sql-probe.ts：
 *   一条 `UPDATE ... WHERE id IN (...)` 会让批次内互相同名的两条**双双通过守卫**。
 *   这里用 `db.batch()` 把 N 条守卫 UPDATE 打成**一次** D1 查询，
 *   但 batch 内语句**顺序执行**，后一条能看到前一条的写入 → 逐条语义成立。
 */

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

/** 取一个条目的祖先 id 链（自下而上，含自身之前的各级祖先） */
async function ancestorChain(
  db: ReturnType<typeof getDb>,
  userId: string,
  id: string,
): Promise<string[]> {
  const chain: string[] = [];
  let cursor: string | null = id;
  for (let depth = 0; cursor && depth < 64; depth += 1) {
    const up: { parentId: string | null } | undefined = await db
      .select({ parentId: files.parentId })
      .from(files)
      .where(and(eq(files.id, cursor), eq(files.userId, userId)))
      .get();
    cursor = up?.parentId ?? null;
    if (cursor) chain.push(cursor);
  }
  return chain;
}

export async function POST(req: Request) {
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as {
    action?: string;
    ids?: unknown;
    targetParentId?: string | null;
  } | null;

  const action = body?.action;
  if (action !== "move" && action !== "delete") {
    const mapped = batchErrorStatus("invalid_request");
    return NextResponse.json(
      { error: mapped.error, message: "action 必须是 move 或 delete" },
      { status: mapped.status },
    );
  }

  const parsed = parseBatchIds(body?.ids);
  if (!parsed.ok) {
    const mapped = batchErrorStatus(parsed.error);
    return NextResponse.json(
      { error: mapped.error, message: parsed.message },
      { status: mapped.status },
    );
  }
  const ids = parsed.ids;

  const db = getDb(e);

  // ---- 取全部选中条目（一次查询，避免 N 次往返）----
  const rows = await db
    .select({
      id: files.id,
      parentId: files.parentId,
      name: files.name,
      isFolder: files.isFolder,
      isDeleted: files.isDeleted,
    })
    .from(files)
    .where(and(eq(files.userId, userId), inArray(files.id, ids)))
    .all();

  const byId = new Map(rows.map((r) => [r.id, r]));

  // 逐项的初始判定：不存在 / 已删除 → 直接失败，不进入后续处理
  const results = new Map<string, BatchItemResult>();
  const candidates: string[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (!row) {
      results.set(id, {
        id,
        ok: false,
        error: "not_found",
        message: "文件不存在",
      });
      continue;
    }
    if (row.isDeleted) {
      results.set(id, {
        id,
        ok: false,
        error: "not_found",
        message: "文件已被删除",
      });
      continue;
    }
    candidates.push(id);
  }

  // ===================================================================
  // 批量删除：软删除到回收站（与单个删除同口径：文件夹连带整棵子树）
  // ===================================================================
  if (action === "delete") {
    // 只处理顶层选中项：祖先也在选中集合里的条目，随祖先一起被删，
    // 无需重复处理（collectSubtree 会把子孙一并纳入）。
    const chainCache = new Map<string, string[]>();
    for (const id of candidates) {
      chainCache.set(id, await ancestorChain(db, userId, id));
    }
    const { topLevel: realTopLevel } = selectTopLevelEntries(candidates, (id) =>
      chainCache.get(id) ?? [],
    );

    const deleteIds = new Set<string>();
    for (const id of realTopLevel) {
      const row = byId.get(id)!;
      const { ids: subtree } = row.isFolder
        ? await collectSubtree(db, userId, id)
        : { ids: [id] };
      for (const sid of subtree) deleteIds.add(sid);
    }

    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const unique = [...deleteIds];
    const statements = [];
    for (let i = 0; i < unique.length; i += 50) {
      const slice = unique.slice(i, i + 50);
      statements.push(
        db
          .update(files)
          .set({ isDeleted: true, deletedAt: now, updatedAt: now })
          .where(and(eq(files.userId, userId), inArray(files.id, slice))),
      );
    }
    if (statements.length) await db.batch(statements as never);

    for (const id of candidates) {
      if (results.has(id)) continue;
      results.set(id, { id, ok: true });
    }

    await writeAuditLog(
      e,
      { id: userId, email },
      AUDIT_ACTIONS.fileBatchDelete,
      null,
      { count: candidates.length, ids: candidates },
    );

    const summary = summarizeBatch(ids.map((id) => results.get(id)!));
    return NextResponse.json({
      ok: summary.failed === 0,
      action,
      ...summary,
      deleted: unique.length,
    });
  }

  // ===================================================================
  // 批量移动
  // ===================================================================

  // ---- 目标目录 ----
  const targetParentId = body?.targetParentId ?? null;
  if (targetParentId !== null) {
    const parent = await db
      .select({
        id: files.id,
        userId: files.userId,
        isFolder: files.isFolder,
        isDeleted: files.isDeleted,
      })
      .from(files)
      .where(eq(files.id, targetParentId))
      .get();
    try {
      assertUsableParent(targetParentId, parent, userId);
    } catch (err) {
      if (err instanceof MoveError) {
        const mapped = batchErrorStatus(
          err.code === "invalid_parent" ? "invalid_parent" : "move_cycle",
        );
        return NextResponse.json(
          { error: mapped.error, message: mapped.message },
          { status: mapped.status },
        );
      }
      throw err;
    }
  }

  // ---- 祖先连带：只处理顶层选中项 ----
  const chainCache = new Map<string, string[]>();
  for (const id of candidates) {
    chainCache.set(id, await ancestorChain(db, userId, id));
  }
  const { topLevel } = selectTopLevelEntries(candidates, (id) => chainCache.get(id) ?? []);

  // ---- 逐条判定（循环检测等）----
  const movable: Array<{ id: string; name: string }> = [];
  for (const id of topLevel) {
    const row = byId.get(id)!;
    try {
      if (row.isFolder && targetParentId !== null) {
        const ancestors = new Set<string>(chainCache.get(id) ?? []);
        // 目标目录的祖先链里若含本条目 → 目标在自己的子树里 → 成环。
        // 本条目的祖先链不含自己，但目标目录的祖先链需要单独求。
        const targetAncestors = await ancestorChain(db, userId, targetParentId);
        for (const a of targetAncestors) ancestors.add(a);
        assertNoCycle(row, targetParentId, ancestors);
      }
      movable.push({ id, name: row.name });
    } catch (err) {
      if (err instanceof MoveError) {
        results.set(id, {
          id,
          ok: false,
          error: err.code === "cycle" ? "move_cycle" : "not_found",
          message: err.message,
        });
        continue;
      }
      throw err;
    }
  }

  // ---- 逐条执行（一次 db.batch = 一次 D1 查询）----
  // 顺序执行 ⇒ 后一条的守卫能看到前一条的写入 ⇒ 批次内同名自然互斥。
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (movable.length > 0) {
    const statements = movable.map((m) =>
      guardedMoveBuilder(db, {
        id: m.id,
        userId,
        name: m.name,
        targetParentId,
        updatedAtSeconds: nowSeconds,
      }),
    );
    const batchResults = await db.batch(statements as never);
    for (let i = 0; i < movable.length; i += 1) {
      const m = movable[i];
      const changes = changedRows((batchResults as any[])[i]);
      if (changes === 1) {
        results.set(m.id, { id: m.id, ok: true });
      } else {
        // changes=0 ⇒ 守卫挡下：目标位置已有同名条目（或条目刚被别人删掉）
        results.set(m.id, {
          id: m.id,
          ok: false,
          error: "name_conflict",
          message: "目标位置已存在同名文件",
        });
      }
    }
  }

  // 随祖先走的条目：视为成功（它确实跟着祖先移动了）
  for (const id of candidates) {
    if (results.has(id)) continue;
    results.set(id, { id, ok: true });
  }

  await writeAuditLog(
    e,
    { id: userId, email },
    AUDIT_ACTIONS.fileBatchMove,
    null,
    { count: candidates.length, ids: candidates, targetParentId },
  );

  const summary = summarizeBatch(ids.map((id) => results.get(id)!));
  return NextResponse.json({
    ok: summary.failed === 0,
    action,
    ...summary,
    moved: summary.succeeded,
    maxBatchSize: MAX_BATCH_SIZE,
  });
}
