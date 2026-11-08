import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env, type Db } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { isAdminRole } from "@/lib/roles";
import { hasPermission, type Permission } from "@/lib/permissions";

export type AdminCtx = { e: Env; db: Db; userId: string; email: string };

/**
 * 鉴权结果用显式联合类型返回，禁止 throw。
 * 原因：Next App Router 的 route handler 只识别 redirect/notFound 这类内部错误，
 * 抛出 Response 会被原样 rethrow，最终变成 500 而不是 401/403。
 */
export type RequireAdminResult =
  | { ok: true; ctx: AdminCtx }
  | { ok: false; response: NextResponse };

const unauthorized = () =>
  NextResponse.json({ error: "unauthorized" }, { status: 401 });
const forbidden = () =>
  NextResponse.json({ error: "forbidden" }, { status: 403 });

async function loadUser(userId: string, e: Env) {
  const db = getDb(e);
  const row = await db
    .select({
      role: users.role,
      email: users.email,
      isBanned: users.isBanned,
      permissions: users.permissions,
    })
    .from(users)
    .where(eq(users.id, userId))
    .get();
  return { db, row };
}

/**
 * 校验当前登录用户是否为管理员。
 * 以数据库记录为准（而非 JWT 快照），因此后台降级/封禁对 API 立即生效。
 */
export async function requireAdmin(): Promise<RequireAdminResult> {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, response: unauthorized() };

  const { db, row } = await loadUser(userId, e);
  if (!row) return { ok: false, response: unauthorized() };
  if (row.isBanned) return { ok: false, response: forbidden() };
  if (!isAdminRole(row.role, row.email)) {
    return { ok: false, response: forbidden() };
  }

  return { ok: true, ctx: { e, db, userId, email: row.email } };
}

/**
 * 细粒度权限校验：主管理员恒通过；其余管理员按 permissions 数组判定。
 * 同 requireAdmin：以数据库为准，立即生效。
 */
export async function requirePermission(
  permission: Permission,
): Promise<RequireAdminResult> {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, response: unauthorized() };

  const { db, row } = await loadUser(userId, e);
  if (!row) return { ok: false, response: unauthorized() };
  if (row.isBanned) return { ok: false, response: forbidden() };
  if (!hasPermission(row, permission)) {
    return { ok: false, response: forbidden() };
  }

  return { ok: true, ctx: { e, db, userId, email: row.email } };
}

// ---------- 开放 API（Bearer Token + Cookie 双兼容） ----------

function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const matched = /^Bearer\s+(.+)$/i.exec(header.trim());
  return matched ? matched[1].trim() : null;
}

/**
 * 开放 API 鉴权：
 * - 优先解析 `Authorization: Bearer sk_...`，按 token 查用户；
 * - 无 Bearer 时回落到 Cookie 会话，Web 端与脚本可共用同一套接口。
 * 与 requireAdmin 一样以数据库为准，封禁立即生效。
 */
export async function requireApiUser(
  req: Request,
): Promise<RequireAdminResult> {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const token = bearerToken(req);
  if (token) {
    const db = getDb(e);
    const row = await db
      .select({ id: users.id, email: users.email, isBanned: users.isBanned })
      .from(users)
      .where(eq(users.apiToken, token))
      .get();

    if (!row || row.isBanned) return { ok: false, response: unauthorized() };
    return { ok: true, ctx: { e, db, userId: row.id, email: row.email } };
  }

  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) return { ok: false, response: unauthorized() };

  const { db, row } = await loadUser(userId, e);
  if (!row) return { ok: false, response: unauthorized() };
  if (row.isBanned) return { ok: false, response: forbidden() };

  return { ok: true, ctx: { e, db, userId, email: row.email } };
}
