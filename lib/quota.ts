import { eq, and, sum } from "drizzle-orm";
import { users, files } from "@/drizzle/schema";
import { isMainAdmin } from "@/lib/roles";
import type { Db } from "@/lib/db";

/** 主管理员的占位配额（展示用，代码层豁免一切校验） */
export const MAIN_ADMIN_QUOTA_BYTES = 1099511627776; // 1TB

export type QuotaCheck =
  | { ok: true }
  | { ok: false; used: number; quota: number };

/**
 * 上传配额校验：主管理员永久豁免；
 * 普通用户 已用空间(未删除文件) + 本次大小 > quotaBytes 即拦截。
 */
export async function checkQuota(
  db: Db,
  userId: string,
  email: string | null | undefined,
  additionalBytes: number,
): Promise<QuotaCheck> {
  if (isMainAdmin(email)) return { ok: true };

  const user = await db
    .select({ quotaBytes: users.quotaBytes })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  const quota = Number(user?.quotaBytes ?? 0);

  const row = await db
    .select({ total: sum(files.size) })
    .from(files)
    .where(and(eq(files.userId, userId), eq(files.isDeleted, false)))
    .get();
  const used = Number(row?.total ?? 0);

  if (used + Math.max(0, additionalBytes) > quota) {
    return { ok: false, used, quota };
  }
  return { ok: true };
}
