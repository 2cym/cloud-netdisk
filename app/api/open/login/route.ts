export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { verifyPassword } from "@/lib/crypto";

/**
 * 开放 API 登录：邮箱 + 密码换长期 Bearer Token。
 * 令牌首次登录时生成并复用，便于桌面客户端保存后长期使用。
 */

function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sk_${hex}`;
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    email?: string;
    password?: string;
  } | null;

  // email 归一化必须与注册（/api/register）和 Web 登录（lib/auth.ts 的 authorize）
  // 完全一致：小写 + 去空白。
  // 否则同一个账号用大写写法在网页能登录、在开放 API 却 401。
  const email = (body?.email ?? "").toLowerCase().trim();
  const password = body?.password ?? "";

  if (!email || !password) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }

  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const db = getDb(e);

  const row = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      passwordHash: users.passwordHash,
      isBanned: users.isBanned,
      apiToken: users.apiToken,
    })
    .from(users)
    .where(eq(users.email, email))
    .get();

  // 统一的失败响应：不区分"用户不存在"与"密码错误"，避免账号枚举
  if (!row || !row.passwordHash || row.isBanned) {
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  const valid = await verifyPassword(password, row.passwordHash);
  if (!valid) {
    return NextResponse.json({ error: "invalid_credentials" }, { status: 401 });
  }

  let token = row.apiToken;
  if (!token) {
    token = generateToken();
    try {
      await db.update(users).set({ apiToken: token }).where(eq(users.id, row.id)).run();
    } catch {
      // api_token 唯一约束极小概率碰撞：换一个再写一次
      token = generateToken();
      await db.update(users).set({ apiToken: token }).where(eq(users.id, row.id)).run();
    }
  }

  return NextResponse.json({
    token,
    tokenType: "Bearer",
    user: { id: row.id, email: row.email, name: row.name },
  });
}
