export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { createAuth } from "@/lib/auth";
import { isMainAdmin } from "@/lib/roles";
import {
  readDownloadQuota,
  readDownloadUsage,
  secondsUntilUtcMidnight,
  utcDayKey,
} from "@/lib/download-quota";

/**
 * GET /api/me/download-quota
 *
 * 当前登录用户的每日下载流量配额状态（纯读取，不产生任何写入）。
 *
 * 供前端「我的配额」面板使用，让用户自己感知：
 * - 今日（UTC）已用多少字节
 * - 配额是多少（null = 不限，存量账号默认不设限）
 * - 剩余多少字节（不限时为 null）
 * - 距下一个 UTC 日零点还有多少秒（配额重置时刻，与 B2 对齐）
 *
 * 主管理员在代码层豁免配额，isExempt 为 true，且不受 used/quota 限制。
 */
export async function GET(_req: Request) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  const email = session?.user?.email ?? null;
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);

  const quota = await readDownloadQuota(db, userId);
  const today = utcDayKey();
  const used = await readDownloadUsage(db, userId, today);

  const isExempt = isMainAdmin(email ?? undefined);

  const remaining =
    quota === null || isExempt ? null : Math.max(0, quota - used);

  return NextResponse.json({
    userId,
    day: today,
    quotaBytes: quota === null ? null : Number(quota),
    usedToday: used,
    remainingBytes: remaining,
    isExempt,
    resetInSeconds: secondsUntilUtcMidnight(),
  });
}
