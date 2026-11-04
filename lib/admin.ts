import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env, type Db } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";

// 允许直接通过的管理员邮箱（硬编码白名单）
const ADMIN_EMAILS = new Set(["cymcmx@outlook.com"]);

export type AdminCtx = { e: Env; db: Db; userId: string };

/**
 * 校验当前登录用户是否为管理员（role === 'admin' 或邮箱命中白名单）。
 * 返回解析好的上下文；非管理员抛出一个已构造好的 NextResponse 错误。
 */
export async function requireAdmin(): Promise<AdminCtx> {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) {
    throw new NextResponse(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const db = getDb(e);
  const row = await db
    .select({ role: users.role, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  const isAdmin =
    (row && row.role === "admin") ||
    (row?.email != null && ADMIN_EMAILS.has(row.email.toLowerCase()));

  if (!isAdmin) {
    throw new NextResponse(JSON.stringify({ error: "forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }

  return { e, db, userId };
}

/** 把 requireAdmin 抛出的 NextResponse 转成统一响应（非错误路径直接返回结果）。 */
export async function adminGuard(
  fn: (ctx: AdminCtx) => Promise<Response>,
): Promise<Response> {
  try {
    const ctx = await requireAdmin();
    return await fn(ctx);
  } catch (err) {
    if (err instanceof NextResponse) return err;
    throw err;
  }
}