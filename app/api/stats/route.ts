export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq, sum, and } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, users } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { isMainAdmin } from "@/lib/roles";


export async function GET() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const row = await db
    .select({ total: sum(files.size) })
    .from(files)
    .where(
      and(
        eq(files.userId, session.user.id),
        // 只统计未删除的文件，回收站里的不计入已用空间
        eq(files.isDeleted, false),
      ),
    )
    .get();

  const userRow = await db
    .select({ quotaBytes: users.quotaBytes })
    .from(users)
    .where(eq(users.id, session.user.id))
    .get();

  const totalBytes = Number(row?.total ?? 0);
  // 主管理员无限制：quotaBytes 返回 null，前端显示"无限制"且不渲染进度条
  const quotaBytes = isMainAdmin(session.user.email) ? null : Number(userRow?.quotaBytes ?? 0);
  return NextResponse.json({ usedBytes: totalBytes, quotaBytes });
}