/**
 * 批量操作的语义层（纯逻辑，不碰 D1 / S3）。
 *
 * 抽出独立模块的理由与 lib/file-move.ts 相同：**最容易出错的不是网络调用，
 * 而是批量特有的判定规则**。批量比单个多了三个新问题：
 *
 *   1. **去重**：同一个 id 被提交两次、或父子同时被选中，
 *      重复处理会产出「移动两次」这类怪异结果。
 *   2. **祖先连带**：用户同时选中文件夹 A 和 A 内部的条目 B 时，
 *      A 被移动后 B 已经在 A 里跟着走了；若再单独移动 B，
 *      B 会被「从 A 里拽出来」放到目标目录 —— 这几乎肯定不是用户想要的。
 *      正确做法是**只处理顶层选中项**，让子孙跟随祖先走。
 *   3. **同名互斥**：批次里两个同名条目移到同一目录，
 *      第二个必然与第一个冲突。逐条执行即可自然化解（见下）。
 *
 * 【为什么必须逐条执行】
 *   实测（.audit/phase4/batch-sql-probe.ts 场景 C）：
 *   一条 `UPDATE ... WHERE id IN (...)` 处理批次内互相同名的两条时，
 *   **两条都通过了守卫**（changes=2，目标目录留下两个同名条目）。
 *   原因：同一条语句内，守卫子查询看到的是**语句开始时的快照**，
 *   看不到同批次其它行将要造成的结果。
 *
 *   逐条执行时，第 2 条的守卫能看到第 1 条刚写下的行 → 正确被挡。
 *   实测（.audit/phase4/batch-batch-probe.ts）：`db.batch()` 内语句
 *   **顺序执行**，后一条能看到前一条的写入 —— 所以逐条语义可以
 *   在**一次 D1 查询**内成立（batch 计为一次查询，不受 1000 次调用上限约束）。
 */

/** 单次批量请求允许的最大条目数。
 *
 * 依据：D1 单次 Worker 调用的查询数上限（免费版 1000 / 付费版 10000），
 * 加上每个条目都要做一次存在性/归属校验。1000 条既够用，
 * 又留出了充足的余量（校验 + 写入至少两次查询）。
 */
export const MAX_BATCH_SIZE = 1000;

/** 批量操作的机器可读错误码 */
export type BatchErrorCode =
  /** 请求体格式不对（ids 不是数组、超过上限等） */
  | "invalid_request"
  /** 条目不存在、不属于当前用户，或已在回收站 */
  | "not_found"
  /** 目标目录无效（不存在 / 不属于当前用户 / 不是文件夹 / 已删除） */
  | "invalid_parent"
  /** 移动会成环（文件夹移进自己或自己的子孙） */
  | "move_cycle"
  /** 目标位置已有同名条目 */
  | "name_conflict"
  /** 其它未分类失败 */
  | "batch_failed";

/** 单个条目的处理结果 */
export type BatchItemResult = {
  id: string;
  /** 是否成功 */
  ok: boolean;
  /** 失败时的错误码 */
  error?: BatchErrorCode;
  /** 失败时的可读原因 */
  message?: string;
};

/** 批量操作的汇总结果 */
export type BatchSummary = {
  /** 成功的条目数 */
  succeeded: number;
  /** 失败的条目数 */
  failed: number;
  /** 逐项结果（顺序与请求里的 ids 一致） */
  results: BatchItemResult[];
};

/**
 * 解析并校验请求里的 ids。
 *
 * 规则：
 *   - 必须是数组；
 *   - 每项必须是非空字符串；
 *   - 数量不超过 MAX_BATCH_SIZE；
 *   - **去重但保序**（保序很重要：逐条执行时，
 *     「同名条目里哪个先落位」由顺序决定，用户看到的名字顺序才稳定）。
 */
export function parseBatchIds(raw: unknown): {
  ok: true;
  ids: string[];
} | {
  ok: false;
  error: BatchErrorCode;
  message: string;
} {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "invalid_request", message: "ids 必须是数组" };
  }
  if (raw.length === 0) {
    return { ok: false, error: "invalid_request", message: "请至少选择一个条目" };
  }
  if (raw.length > MAX_BATCH_SIZE) {
    return {
      ok: false,
      error: "invalid_request",
      message: `一次最多处理 ${MAX_BATCH_SIZE} 个条目（收到 ${raw.length} 个）`,
    };
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "invalid_request", message: "ids 中含有无效条目" };
    }
    const id = item.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length === 0) {
    return { ok: false, error: "invalid_request", message: "请至少选择一个条目" };
  }
  return { ok: true, ids };
}

/** 条目的最小信息（判定祖先/子孙关系用） */
export type BatchEntryLike = {
  id: string;
  parentId: string | null;
  isFolder: boolean;
};

/**
 * 从选中项里挑出**顶层项**（祖先也被选中的那些视为「随祖先走」）。
 *
 * 例：选中 A（文件夹）与 A/B（文件）→ 只处理 A，B 跟随 A 走。
 *
 * 判定方式：若某条目的任一祖先也在选中集合里，它就是「随祖先走」的条目。
 * ancestorsOf 需要调用方提供「某条目的祖先 id 链」。
 */
export function selectTopLevelEntries(
  selectedIds: ReadonlyArray<string>,
  ancestorsOf: (id: string) => ReadonlyArray<string>,
): {
  /** 需要单独处理的条目 id（保持与 selectedIds 一致的相对顺序） */
  topLevel: string[];
  /** 随祖先走的条目 id（按 selectedIds 顺序） */
  inherited: string[];
} {
  const selected = new Set(selectedIds);
  const topLevel: string[] = [];
  const inherited: string[] = [];

  for (const id of selectedIds) {
    const ancestors = ancestorsOf(id);
    // 祖先里有任何一个也在选中集合里 → 本条目随祖先走
    const hasSelectedAncestor = ancestors.some((a) => selected.has(a));
    if (hasSelectedAncestor) inherited.push(id);
    else topLevel.push(id);
  }

  return { topLevel, inherited };
}

/** 汇总逐项结果 */
export function summarizeBatch(results: BatchItemResult[]): BatchSummary {
  let succeeded = 0;
  let failed = 0;
  for (const r of results) {
    if (r.ok) succeeded += 1;
    else failed += 1;
  }
  return { succeeded, failed, results };
}

/** 批量错误码 → HTTP 状态码与可读文案。 */
export function batchErrorStatus(code: BatchErrorCode): {
  status: number;
  error: string;
  message: string;
} {
  switch (code) {
    case "invalid_request":
      return { status: 400, error: "invalid_request", message: "请求参数不合法" };
    case "not_found":
      return { status: 404, error: "not_found", message: "文件不存在" };
    case "invalid_parent":
      return { status: 400, error: "invalid_parent", message: "目标目录无效" };
    case "move_cycle":
      return {
        status: 400,
        error: "move_cycle",
        message: "不能把文件夹移动到它自己或它的子目录里面",
      };
    case "name_conflict":
      return { status: 409, error: "name_conflict", message: "目标位置已存在同名文件" };
    default:
      return { status: 500, error: "batch_failed", message: "批量操作失败" };
  }
}
