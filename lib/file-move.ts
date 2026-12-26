/**
 * 文件/文件夹「移动 + 重命名」的语义层（纯逻辑，不碰 D1 / S3）。
 *
 * 抽出独立模块的理由与 lib/storage-node-policy.ts 相同：**最容易出错的不是
 * 网络调用，而是判定规则**。移动涉及三类判定，每一类都可能悄悄把树搞坏：
 *
 *   1. **循环**：把文件夹移动到它自己的子目录里，会让树变成环，
 *      之后任何一次「收集子树」都会无限循环。
 *   2. **同名**：同一目录里出现两个同名条目，用户会看到两个「文档」，
 *      而 WebDAV / 移动端在按名字查找时会拿到不确定的那一个。
 *   3. **越权**：目标目录必须属于同一用户，且不能是已删除的目录。
 *
 * 关键口径（与 WebDAV 的 MOVE 保持一致，见 lib/webdav/handler.ts）：
 *   - 同名判定**大小写不敏感**（`lower(name)`），与 findChild 的既有口径相同；
 *   - 已软删除（回收站里）的条目**不参与**同名冲突判定；
 *   - 别的用户的条目**不参与**同名冲突判定。
 *
 * 这里的函数只做「判定」，不执行写入。真正的写入在
 * app/api/files/[id]/route.ts 里用**一条条件式 UPDATE**完成，
 * 判定与写入在同一时刻由数据库裁决，避免「先查后写」的竞态窗口。
 */

/** 移动/改名的机器可读错误码 */
export type MoveErrorCode =
  /** 目标条目不存在，或不属于当前用户 */
  | "not_found"
  /** 目标条目已在回收站，不可改名/移动 */
  | "deleted"
  /** 目标父目录不存在、不属于当前用户，或不是文件夹 */
  | "invalid_parent"
  /** 把文件夹移动到它自己或自己的子孙目录（会成环） */
  | "cycle"
  /** 目标目录下已有同名条目 */
  | "name_conflict"
  /** 名称非法（空、含路径分隔符、过长等） */
  | "invalid_name";

export class MoveError extends Error {
  readonly code: MoveErrorCode;
  /** 造成冲突的既有条目名（仅 name_conflict 有） */
  readonly conflictName?: string;

  constructor(code: MoveErrorCode, message: string, conflictName?: string) {
    super(message);
    this.name = "MoveError";
    this.code = code;
    this.conflictName = conflictName;
  }
}

/** 名称长度上限（与 WebDAV / 常见文件系统一致） */
export const MAX_NAME_LENGTH = 255;

/**
 * 名称合法性检查。
 *
 * 拒绝的内容：
 *   - 首尾空白（会被静默 trim 掉，留着会造成「看起来同名其实不同名」）；
 *   - 路径分隔符 `/` 与 `\`（会破坏 WebDAV 的路径层级）；
 *   - 控制字符（会污染 Content-Disposition 等响应头）；
 *   - `.` 与 `..`（WebDAV 路径语义里的特殊目录）；
 *   - 过长名称。
 */
export function validateName(raw: unknown): { ok: true; name: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") return { ok: false, reason: "名称必须是字符串" };
  const name = raw.trim();
  if (!name) return { ok: false, reason: "名称不能为空" };
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, reason: `名称过长（上限 ${MAX_NAME_LENGTH} 字符）` };
  }
  if (name === "." || name === "..") {
    return { ok: false, reason: "名称不能是 . 或 .." };
  }
  if (/[\\/]/.test(name)) {
    return { ok: false, reason: "名称不能包含路径分隔符" };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, reason: "名称不能包含控制字符" };
  }
  return { ok: true, name };
}

/** 判定所需的最小条目信息 */
export type EntryLike = {
  id: string;
  userId: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  isDeleted: boolean;
};

/** 父目录判定所需的最小信息 */
export type ParentLike = {
  id: string;
  userId: string;
  isFolder: boolean;
  isDeleted: boolean;
};

/** 同名比较：大小写不敏感（与 WebDAV findChild 口径一致） */
export function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * 判定「目标父目录」是否可用。
 *
 * 规则：
 *   - parentId 为 null → 根目录，恒可用；
 *   - 否则父目录必须存在、属于同一用户、是文件夹、且未删除。
 */
export function assertUsableParent(
  parentId: string | null,
  parent: ParentLike | null | undefined,
  userId: string,
): void {
  if (parentId === null) return;
  if (!parent) {
    throw new MoveError("invalid_parent", "目标目录不存在");
  }
  if (parent.userId !== userId) {
    throw new MoveError("invalid_parent", "目标目录不存在");
  }
  if (!parent.isFolder) {
    throw new MoveError("invalid_parent", "目标必须是一个文件夹");
  }
  if (parent.isDeleted) {
    throw new MoveError("invalid_parent", "目标目录已被删除");
  }
}

/**
 * 判定「移动文件夹到 X」是否会成环。
 *
 * 成环有两种形态：
 *   1. 移动到自己（targetParentId === entry.id）；
 *   2. 移动到自己的子孙目录（targetParentId 在 entry 的子树里）。
 *
 * 第二种必须依赖**祖先链**或**子孙集合**才能判定。调用方负责取到
 * ancestorIdsOf(targetParentId) 与 descendantIdsOf(entry.id)，
 * 本函数只做纯判定，便于逐条单测。
 */
export function assertNoCycle(
  entry: Pick<EntryLike, "id" | "isFolder">,
  targetParentId: string | null,
  ancestorIdsOfTarget: ReadonlySet<string>,
): void {
  if (targetParentId === null) return;
  if (targetParentId === entry.id) {
    throw new MoveError("cycle", "不能把文件夹移动到它自己里面");
  }
  if (entry.isFolder && ancestorIdsOfTarget.has(entry.id)) {
    throw new MoveError("cycle", "不能把文件夹移动到它自己的子目录里面");
  }
}

/**
 * 判定「目标目录里是否已有同名条目」。
 *
 * 只统计：同一用户 + 未删除 + 同目录 + 名字大小写不敏感相同。
 * 调用方需传入 excludeId（被移动的条目自身）以免把自己算成冲突。
 */
export function findNameConflict(
  siblings: ReadonlyArray<Pick<EntryLike, "id" | "name" | "isDeleted" | "userId">>,
  userId: string,
  targetParentId: string | null,
  targetName: string,
  excludeId: string,
): { id: string; name: string } | null {
  for (const s of siblings) {
    if (s.id === excludeId) continue;
    if (s.userId !== userId) continue;
    if (s.isDeleted) continue;
    if (!sameName(s.name, targetName)) continue;
    return { id: s.id, name: s.name };
  }
  return null;
}

/**
 * 移动/改名失败的 HTTP 映射。
 *
 * 409 用于「与当前状态冲突」（同名、已删除），400 用于「请求本身不对」
 * （非法名称、非法目标目录、成环）。
 */
export function moveErrorStatus(code: MoveErrorCode): {
  status: number;
  error: string;
  message: string;
} {
  switch (code) {
    case "not_found":
      return { status: 404, error: "not_found", message: "文件不存在" };
    case "deleted":
      return { status: 409, error: "file_deleted", message: "文件已被删除，无法移动或重命名" };
    case "invalid_parent":
      return { status: 400, error: "invalid_parent", message: "目标目录无效" };
    case "cycle":
      return { status: 400, error: "move_cycle", message: "不能把文件夹移动到它自己或它的子目录里面" };
    case "name_conflict":
      return { status: 409, error: "name_conflict", message: "目标位置已存在同名文件" };
    case "invalid_name":
      return { status: 400, error: "invalid_name", message: "名称不合法" };
    default:
      return { status: 500, error: "move_failed", message: "移动失败" };
  }
}

/* ------------------------------------------------------------------ *
 * 守卫 SQL（生产代码与测试共用同一份，避免多处漂移）
 * ------------------------------------------------------------------ *
 *
 * 为什么集中在这里：
 *   守卫语句一旦在多处各写一遍，迟早会漂移 —— 而「同名冲突」与
 *   「回收站保护」这两条判定恰恰是**不能靠先查后写**保证的：
 *   先查后写存在「查完之后、写入之前」的窗口，两个并发请求会双双通过检查，
 *   最终落库两个同名条目。
 *
 * 把守卫写进语句本身，写锁串行化就让「判冲突」与「写」变成同一个原子步骤。
 *
 * 两条关键设计：
 *   1. 子查询**不引用被更新的行**。目标父目录与目标名一律走绑定参数。
 *      （实测：写成 `c.parent_id IS files.parent_id` 这类外层引用时，
 *      SQLite 求值到的可能是已被 SET 改写的值，守卫会直接失效。）
 *   2. `parent_id IS ?` 用 IS 而不是 =，根目录（NULL）才能正确参与同名判定。
 */

import { sql } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import type { Db } from "@/lib/db";

/**
 * 条件式 UPDATE：改名 + 移动一步完成。
 *
 * 守卫：
 *   - `is_deleted = 0`：回收站里的条目不可被改名/移动（防 TOCTOU 复活）；
 *   - `NOT EXISTS(…)`：目标位置不得已有同用户、未删除、同目录、
 *     大小写不敏感同名的**其它**条目。
 *
 * 返回 changes=0 ⇒ 守卫挡下了（同名冲突 / 条目已被删除）。
 */
export function guardedMoveUpdate(params: {
  id: string;
  userId: string;
  nextName: string;
  nextParentId: string | null;
  updatedAtSeconds: number;
}) {
  const { id, userId, nextName, nextParentId, updatedAtSeconds } = params;
  return sql`
    UPDATE files
       SET name = ${nextName},
           parent_id = ${nextParentId},
           updated_at = ${updatedAtSeconds}
     WHERE id = ${id}
       AND user_id = ${userId}
       AND is_deleted = 0
       AND NOT EXISTS (
         SELECT 1 FROM files c
          WHERE c.user_id = ${userId}
            AND c.id <> ${id}
            AND c.is_deleted = 0
            AND c.parent_id IS ${nextParentId}
            AND lower(c.name) = lower(${nextName})
       )
  `;
}

/**
 * 条件式 INSERT：新建文件夹 / 空文件。
 *
 * 守卫：目标位置不得已有同用户、未删除、大小写不敏感同名的条目。
 * 返回 changes=0 ⇒ 守卫挡下了（同名冲突）。
 */
export function guardedCreateInsert(params: {
  id: string;
  userId: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
  createdAtSeconds: number;
}) {
  const { id, userId, name, parentId, isFolder, createdAtSeconds } = params;
  // SQLite 没有布尔类型：必须落成 0/1
  const isFolderFlag = isFolder ? 1 : 0;
  return sql`
    INSERT INTO files (id, user_id, parent_id, name, is_folder, size, created_at, updated_at)
    SELECT ${id}, ${userId}, ${parentId}, ${name}, ${isFolderFlag}, 0, ${createdAtSeconds}, ${createdAtSeconds}
     WHERE NOT EXISTS (
       SELECT 1 FROM files c
        WHERE c.user_id = ${userId}
          AND c.is_deleted = 0
          AND c.parent_id IS ${parentId}
          AND lower(c.name) = lower(${name})
     )
  `;
}

/** 从 D1 / node:sqlite 的执行结果里取「影响行数」。 */
export function changedRows(result: unknown): number {
  const meta = (result as any)?.meta;
  if (meta && typeof meta.changes === "number") return Number(meta.changes);
  if (typeof (result as any)?.changes === "number") {
    return Number((result as any).changes);
  }
  return 0;
}

/**
 * 批量移动用的守卫 UPDATE（drizzle builder 形式）。
 *
 * 与 guardedMoveUpdate **同一口径**，但返回 builder 而不是裸 SQL 片段——
 * 因为 `db.batch()` 只接受带 `_prepare()` 的 builder，不能直接传裸 `sql`。
 * 两份定义放在同一个模块，避免口径漂移。
 *
 * 批量移动**必须逐条执行**（见 lib/file-batch.ts 顶部注释）：
 * 一条 `UPDATE ... WHERE id IN (...)` 会让批次内互相同名的两条双双通过守卫。
 * `db.batch()` 内语句顺序执行，后一条能看到前一条的写入 ⇒ 逐条语义成立，
 * 且整个批次只消耗**一次** D1 查询（batch 计为一次查询）。
 */
export function guardedMoveBuilder(
  db: Db,
  params: {
    id: string;
    userId: string;
    name: string;
    targetParentId: string | null;
    updatedAtSeconds: number;
  },
) {
  const { id, userId, name, targetParentId, updatedAtSeconds } = params;
  return db
    .update(files)
    .set({
      name,
      parentId: targetParentId,
      updatedAt: new Date(updatedAtSeconds * 1000),
    })
    .where(
      sql`id = ${id} AND user_id = ${userId} AND is_deleted = 0
          AND NOT EXISTS (
            SELECT 1 FROM files c
             WHERE c.user_id = ${userId}
               AND c.id <> ${id}
               AND c.is_deleted = 0
               AND c.parent_id IS ${targetParentId}
               AND lower(c.name) = lower(${name})
          )`,
    );
}
