import { eq, sql } from "drizzle-orm";
import { downloadQuotaUsage, users } from "@/drizzle/schema";
import { isMainAdmin } from "@/lib/roles";
import { parseRangeSpec } from "@/lib/download-response";
import type { Db } from "@/lib/db";

/**
 * 每用户每日下载流量配额。
 *
 * ## 为什么需要它
 *
 * B2 免费档的日配额（下载带宽 + Class B 事务数）在 00:00 **GMT** 重置，
 * 触顶后所有下载返回 403 `cap exceeded`。而 B2 **没有**公开的用量查询 API，
 * 应用侧只能看到「Worker 发起/签发了几次下载」，看不到「哪个用户吃掉了额度」。
 *
 * 于是配额只能做在**用户维度**：给每个用户一个每日下载字节上限，
 * 超了就直接拒绝，省下的是真实的 B2 额度。
 *
 * ## 三条设计约束
 *
 * 1. **默认不限**：配额存在 `users.download_quota_bytes`，为 `null` 表示不限。
 *    存量账号全部是 `null` → 行为零变化，也不产生任何额外写入。
 * 2. **主管理员豁免**：与 `lib/quota.ts`（存储配额）保持同一语义。
 * 3. **UTC 日口径**：与 B2 的配额重置时刻对齐，两个数字可以直接对照。
 *
 * ## 计量口径
 *
 * **按本次请求实际涉及的字节数计入**，与 B2 的计费口径一致
 * （B2 侧重复下载同一段同样消耗额度）：
 *
 * - 直传（302 预签名）：应用看不到真实字节，按文件大小**估算**；
 * - 中转：按本次响应实际长度计入（整段 = 文件大小；分段 = 该段长度）。
 *
 * 断点续传的分段互不重叠，因此分段下载的总计入量等于文件大小，**不会重复计费**。
 *
 * ## 并发正确性
 *
 * 扣减是**一条原子语句**完成（`INSERT ... ON CONFLICT DO UPDATE ... WHERE ... RETURNING`），
 * 不存在「先查后写」的读-改-写窗口：两个并发请求各看到自己那条语句的返回值，
 * 必然只有一个越过配额线。守卫不满足时 DO UPDATE 被跳过、RETURNING 返回空行，
 * 且**原行的字节数保持不变**（被拒绝的请求不扣费）。
 */

/** 配额被拒绝时的错误码（客户端据此展示可读提示） */
export const DOWNLOAD_QUOTA_ERROR = "download_quota_exceeded";

/** 配额拒绝时的 HTTP 状态码：429 + Retry-After，语义为「今天用完了」 */
export const DOWNLOAD_QUOTA_STATUS = 429;

export type DownloadQuotaCheck =
  | { ok: true; bytes: number; day: string }
  | { ok: false; used: number; quota: number; bytes: number; day: string };

/**
 * UTC 日键（YYYY-MM-DD）。
 *
 * 用 UTC 而不是本地时区：B2 的日配额在 00:00 GMT 重置，
 * 只有同一口径才能把「应用侧用量」与「B2 侧用量」直接对照。
 */
export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * 距离下一个 UTC 日零点的秒数（用于 Retry-After）。
 */
export function secondsUntilUtcMidnight(now: Date = new Date()): number {
  const next = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

/**
 * 本次请求应当计入的字节数。
 *
 * - 无 Range → 整个文件；
 * - 有合法 Range → 该分段的实际长度（`bytes=start-end` 的 end-start+1）；
 * - Range 非法 / 越界 → 按整段计（该路径随后会走 416 并归还预扣额度）。
 *
 * @param range 归一化后的 Range（`parseRangeHeader` 的输出，string | null）
 */
export function expectedDownloadBytes(
  range: string | null | undefined,
  totalSize: number,
): number {
  const total = Math.max(0, Number(totalSize) || 0);
  if (!range) return total;
  const spec = parseRangeSpec(range, total);
  if (!spec) return total;
  return Math.max(0, spec.end - spec.start + 1);
}

/** 读取用户的每日下载配额；null = 不限 */
export async function readDownloadQuota(
  db: Db,
  userId: string,
): Promise<number | null> {
  const row = await db
    .select({ quota: users.downloadQuotaBytes })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  if (!row || row.quota === null || row.quota === undefined) return null;
  const q = Number(row.quota);
  return Number.isFinite(q) && q >= 0 ? q : null;
}

/** 读取用户当日的已计入下载字节数（没有记录时为 0） */
export async function readDownloadUsage(
  db: Db,
  userId: string,
  day: string = utcDayKey(),
): Promise<number> {
  const row = await db
    .select({ bytes: downloadQuotaUsage.bytes })
    .from(downloadQuotaUsage)
    .where(
      sql`${downloadQuotaUsage.userId} = ${userId} AND ${downloadQuotaUsage.day} = ${day}`,
    )
    .get();
  return row ? Number(row.bytes ?? 0) : 0;
}

/**
 * 预扣本次下载的配额额度。
 *
 * 成功时**已经**把 bytes 计入当日用量（原子语句）；失败时**没有**任何写入。
 *
 * 返回：
 * - `{ ok: true, bytes }`：已计入，bytes 为扣减后的当日总量（不限/豁免时为本次字节数）；
 * - `{ ok: false, used, quota, bytes }`：超限，used 为当前当日已用量。
 */
export async function reserveDownloadQuota(
  db: Db,
  userId: string,
  email: string | null | undefined,
  bytes: number,
): Promise<DownloadQuotaCheck> {
  const amount = Math.max(0, Math.floor(Number(bytes) || 0));

  // 零字节请求：不值得写一行记录
  const day = utcDayKey();
  if (amount === 0) return { ok: true, bytes: 0, day };

  // 主管理员豁免（与存储配额同一语义）
  if (isMainAdmin(email)) return { ok: true, bytes: amount, day };

  const quota = await readDownloadQuota(db, userId);
  // 不限：不产生任何写入（存量账号走的就是这条路径）
  if (quota === null) return { ok: true, bytes: amount, day };

  // 单次请求就超过整日配额：必然拒绝，且不写库
  if (amount > quota) {
    const used = await readDownloadUsage(db, userId);
    return { ok: false, used, quota, bytes: amount, day };
  }

  // 原子扣减：DO UPDATE 带守卫，越线时整条语句不产生任何变更
  const rows = await db
    .insert(downloadQuotaUsage)
    .values({ userId, day, bytes: amount })
    .onConflictDoUpdate({
      target: [downloadQuotaUsage.userId, downloadQuotaUsage.day],
      set: { bytes: sql`${downloadQuotaUsage.bytes} + ${amount}` },
      setWhere: sql`${downloadQuotaUsage.bytes} + ${amount} <= ${quota}`,
    })
    .returning({ bytes: downloadQuotaUsage.bytes });

  if (rows.length) {
    return { ok: true, bytes: Number(rows[0].bytes), day };
  }

  // 守卫不满足 → 被拒。此时行的 bytes 未被改动，读出来给调用方展示
  const used = await readDownloadUsage(db, userId);
  return { ok: false, used, quota, bytes: amount, day };
}

/**
 * 释放已预扣的额度（用于「上游随后失败、实际没有传输」的补偿）。
 *
 * 只会把当日用量减回去，不会减成负数。
 */
export async function releaseDownloadQuota(
  db: Db,
  userId: string,
  bytes: number,
  day: string = utcDayKey(),
): Promise<void> {
  const amount = Math.max(0, Math.floor(Number(bytes) || 0));
  if (amount === 0) return;
  await db
    .update(downloadQuotaUsage)
    .set({ bytes: sql`MAX(0, ${downloadQuotaUsage.bytes} - ${amount})` })
    .where(
      sql`${downloadQuotaUsage.userId} = ${userId} AND ${downloadQuotaUsage.day} = ${day}`,
    )
    .run();
}
