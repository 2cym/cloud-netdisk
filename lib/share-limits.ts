import { and, eq, sql } from "drizzle-orm";
import { shares } from "@/drizzle/schema";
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
