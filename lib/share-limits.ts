import { and, eq, sql } from "drizzle-orm";
import { shareCreateUsage, shares, users } from "@/drizzle/schema";
import { utcDayKey } from "@/lib/download-quota";
import type { Db } from "@/lib/db";

/**
 * 分享链接的有效期与下载次数上限。
 *
 * ## 为什么需要它
 *
 * 公开分享是**唯一不需要登录就能取走数据的出口**，而分享下载的流量
 * **记在分享所有者头上**（见 `lib/download-quota.ts`：公开分享按所有者计费）。
 *
 * 在配额功能之前，这意味着：拿到链接的任何人都可以无限期、无限次地消耗
 * 所有者的 B2 额度，而所有者既看不见也拦不住——`expires_at` 这一列虽然
 * 早就存在于表结构里，但**创建接口从来不写它**（永远是「永久」），
 * `download_count` 也只是个计数器，没有上限。
 *
 * 本模块给分享补上两个可配置的闸门：
 * - **有效期**：`expires_at`（分钟级精度的过期时间戳）；
 * - **下载次数上限**：`max_downloads`（null = 不限，存量分享默认不限）。
 *
 * ## 计数口径
 *
 * 沿用既有约定（`isFirstRangeSegment`）：**只有「一次新下载的开始」才计数**
 * ——整段下载、或起点为 0 的首个分段算一次；续传段（起点 > 0）与后缀区间
 * （`bytes=-N`）都不再计数。因此断点续传不会把次数刷爆。
 *
 * ## 并发正确性
 *
 * 计数与上限判定是**一条原子语句**：
 *
 * ```sql
 * UPDATE shares SET download_count = download_count + 1
 * WHERE id = ? AND (max_downloads IS NULL OR download_count < max_downloads)
 * RETURNING download_count
 * ```
 *
 * 守卫不满足时该行不会被更新、RETURNING 返回空行 → 判定为「已达上限」。
 * 两个并发请求各自拿到串行后的真实值，**不可能两个都越过上限**。
 * 这与 `lib/download-quota.ts` 的扣减是同一套模式。
 */

/** 分享有效期上限：30 天（防止把链接做成事实上永久有效） */
export const MAX_SHARE_EXPIRY_HOURS = 720;

/** 单个分享允许的最大下载次数 */
export const MAX_SHARE_DOWNLOADS = 10000;

/** 分享状态 */
export type ShareStatus = "active" | "expired" | "limit_reached";

/** 判定所需的最小字段集（兼容 shares 行与列表投影） */
export type ShareLimitView = {
  expiresAt?: Date | null;
  downloadCount?: number | null;
  maxDownloads?: number | null;
};

/** 分享是否已过期 */
export function isShareExpired(
  share: ShareLimitView,
  now: Date = new Date(),
): boolean {
  if (!share.expiresAt) return false;
  const t = share.expiresAt instanceof Date ? share.expiresAt.getTime() : new Date(share.expiresAt as any).getTime();
  return Number.isFinite(t) && t < now.getTime();
}

/** 分享是否已达下载次数上限 */
export function isShareLimitReached(share: ShareLimitView): boolean {
  const max = share.maxDownloads;
  if (max === null || max === undefined) return false;
  const used = Number(share.downloadCount ?? 0);
  return used >= Number(max);
}

/** 综合状态：过期优先，其次次数上限 */
export function shareStatus(
  share: ShareLimitView,
  now: Date = new Date(),
): ShareStatus {
  if (isShareExpired(share, now)) return "expired";
  if (isShareLimitReached(share)) return "limit_reached";
  return "active";
}

/** 剩余可下载次数；null = 不限 */
export function remainingDownloads(share: ShareLimitView): number | null {
  const max = share.maxDownloads;
  if (max === null || max === undefined) return null;
  return Math.max(0, Number(max) - Number(share.downloadCount ?? 0));
}

/**
 * 解析有效期参数（小时）。
 *
 * - `undefined` / `null` / `0` → 永久（`expiresAt = null`）
 * - 1 .. MAX_SHARE_EXPIRY_HOURS → 相对当前时间的过期时刻
 * - 其它 → 无效（调用方返回 400）
 */
export function resolveExpiry(
  hours: number | null | undefined,
  now: Date = new Date(),
): { ok: true; expiresAt: Date | null } | { ok: false } {
  if (hours === undefined || hours === null) return { ok: true, expiresAt: null };
  const h = Number(hours);
  if (!Number.isFinite(h)) return { ok: false };
  if (h === 0) return { ok: true, expiresAt: null };
  if (h < 0 || h > MAX_SHARE_EXPIRY_HOURS) return { ok: false };
  return { ok: true, expiresAt: new Date(now.getTime() + h * 3600_000) };
}

/**
 * 解析下载次数上限。
 *
 * - `undefined` / `null` → 不限（`maxDownloads = null`）
 * - 1 .. MAX_SHARE_DOWNLOADS → 有限上限
 * - 其它 → 无效（调用方返回 400）
 */
export function resolveMaxDownloads(
  value: number | null | undefined,
): { ok: true; maxDownloads: number | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, maxDownloads: null };
  const n = Number(value);
  if (!Number.isFinite(n)) return { ok: false };
  const v = Math.floor(n);
  if (v === 0) return { ok: true, maxDownloads: null };
  if (v < 0 || v > MAX_SHARE_DOWNLOADS) return { ok: false };
  return { ok: true, maxDownloads: v };
}

/**
 * 原子地占用一次下载额度。
 *
 * 成功时下载次数已经 +1；已达上限时**不产生任何变更**并返回 `limit_reached`。
 */
export async function reserveShareDownload(
  db: Db,
  shareId: string,
): Promise<
  { ok: true; downloadCount: number } | { ok: false; reason: "limit_reached" }
> {
  const rows = await db
    .update(shares)
    .set({ downloadCount: sql`${shares.downloadCount} + 1` })
    .where(
      and(
        eq(shares.id, shareId),
        sql`(${shares.maxDownloads} IS NULL OR ${shares.downloadCount} < ${shares.maxDownloads})`,
      ),
    )
    .returning({ downloadCount: shares.downloadCount });

  if (rows.length) {
    return { ok: true, downloadCount: Number(rows[0].downloadCount) };
  }
  return { ok: false, reason: "limit_reached" };
}

/**
 * 归还一次下载额度（用于「占用之后、实际没有传输」的失败路径）。
 *
 * 只会把计数减回去，不会减成负数。
 */
export async function releaseShareDownload(
  db: Db,
  shareId: string,
): Promise<void> {
  await db
    .update(shares)
    .set({ downloadCount: sql`MAX(0, ${shares.downloadCount} - 1)` })
    .where(eq(shares.id, shareId))
    .run();
}

// ---------------------------------------------------------------------------
// 用户级「每日创建分享」上限（Phase 10 · 方向 B）
// ---------------------------------------------------------------------------

/** 分享创建上限被拒绝时的错误码（客户端据此展示可读提示） */
export const SHARE_CREATE_LIMIT_ERROR = "share_create_limit_exceeded";

/** 分享创建上限被拒绝时的 HTTP 状态码（语义同每日下载配额：429 + 次日重置） */
export const SHARE_CREATE_LIMIT_STATUS = 429;

export type ShareCreateReserve =
  | { ok: true; count: number; day: string }
  | { ok: false; used: number; limit: number; day: string };

/**
 * 读取用户的每日分享创建上限；`null` = 不限（存量账号默认不设限，行为零变化）。
 *
 * 0 = 禁止创建分享；主管理员在调用侧豁免（与下载配额同一语义）。
 */
export async function readShareCreateLimit(
  db: Db,
  userId: string,
): Promise<number | null> {
  const row = await db
    .select({ limit: users.shareCreateLimit })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!row || row.limit === null || row.limit === undefined) return null;
  const n = Number(row.limit);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 读取用户当日（UTC 日）已创建的分享数（没有记录时为 0） */
export async function readShareCreateUsage(
  db: Db,
  userId: string,
  day: string = utcDayKey(),
): Promise<number> {
  const row = await db
    .select({ count: shareCreateUsage.count })
    .from(shareCreateUsage)
    .where(
      sql`${shareCreateUsage.userId} = ${userId} AND ${shareCreateUsage.day} = ${day}`,
    )
    .get();
  return row ? Number(row.count ?? 0) : 0;
}

/**
 * 原子地占用一次「创建分享」名额。
 *
 * ## 为什么计数落在独立表（而不是对 shares 做 COUNT）
 *
 * `DELETE /api/shares/[id]` 是**硬删除**（`db.delete(shares)` 行真的没了）。
 * 若用「滚动窗口内 `COUNT(*) FROM shares`」做上限，用户只要
 * 「创建 → 删除 → 创建」就能无限腾出名额，上限形同虚设。
 * 计数单独落 `share_create_usage`（按 UTC 日），删除/过期都不回收。
 *
 * ## 原子性
 *
 * 判定与扣减是**一条语句**（`INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`），
 * 与下载配额（`lib/download-quota.ts`）是同一套模式：
 * 守卫不满足时 DO UPDATE 被跳过、RETURNING 返回空行、原计数不变 → 被拒请求不扣名额。
 * 两个并发请求不可能同时越过上限。
 *
 * ## 返回的 day 是「实际使用的日键」
 *
 * 调用方**必须**把这个 day 原样传给 `releaseShareCreate`，
 * 不能让它自己取「归还时刻」的日键（跨 UTC 零点会错配 —— 这是 Phase 9.2 D-2 的教训）。
 */
export async function reserveShareCreate(
  db: Db,
  userId: string,
  limit: number,
  day: string = utcDayKey(),
): Promise<ShareCreateReserve> {
  const lim = Math.floor(Number(limit));
  if (!Number.isFinite(lim) || lim < 0) {
    // 非法上限按「不限」处理由调用方决定；这里给保守结果：拒绝且不写库
    return { ok: false, used: 0, limit: 0, day };
  }
  if (lim === 0) {
    return { ok: false, used: 0, limit: 0, day };
  }

  // 原子扣减：首次 INSERT 时 count=1（此时 lim>=1 已由上面的分支保证放行），
  // 已存在当日行时走 DO UPDATE 的守卫，越线则整条语句不产生任何变更。
  const rows = await db
    .insert(shareCreateUsage)
    .values({ userId, day, count: 1 })
    .onConflictDoUpdate({
      target: [shareCreateUsage.userId, shareCreateUsage.day],
      set: { count: sql`${shareCreateUsage.count} + 1` },
      setWhere: sql`${shareCreateUsage.count} + 1 <= ${lim}`,
    })
    .returning({ count: shareCreateUsage.count });

  if (rows.length) {
    return { ok: true, count: Number(rows[0].count), day };
  }

  const used = await readShareCreateUsage(db, userId, day);
  return { ok: false, used, limit: lim, day };
}

/**
 * 归还一次已占用的「创建分享」名额（用于「预扣成功但最终没有新建分享」的补偿）。
 *
 * - `day` **必须**传 `reserveShareCreate` 返回的日键（跨零点不能错配）；
 * - 只会把计数减回去，不会减成负数。
 */
export async function releaseShareCreate(
  db: Db,
  userId: string,
  day: string,
): Promise<void> {
  await db
    .update(shareCreateUsage)
    .set({ count: sql`MAX(0, ${shareCreateUsage.count} - 1)` })
    .where(
      sql`${shareCreateUsage.userId} = ${userId} AND ${shareCreateUsage.day} = ${day}`,
    )
    .run();
}
