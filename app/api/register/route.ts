export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { hashPassword } from "@/lib/crypto";


// 邀请码常量
const INVITE_CODE = "*&*Caoym@";

export async function POST(req: Request) {
  const { env } = await getCloudflareContext({ async: true });
  const db = getDb(env as unknown as Env);

  const body = (await req.json().catch(() => null)) as {
    email?: string;
    password?: string;
    name?: string;
    inviteCode?: string;
  } | null;
  if (!body) {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }

  // 邀请码严格校验
  if (body.inviteCode !== INVITE_CODE) {
    return NextResponse.json({ error: "invalid_invite" }, { status: 403 });
  }

  const email = String(body.email ?? "").toLowerCase().trim();
  const password = String(body.password ?? "");
  if (!email || !password) {
    return NextResponse.json({ error: "email_password_required" }, { status: 400 });
  }

  const existing = await db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .get();
  if (existing) {
    return NextResponse.json({ error: "email_exists" }, { status: 409 });
  }

  const passwordHash = await hashPassword(password);
  try {
    await db.insert(users).values({
      email,
      name: body.name ? String(body.name) : email.split("@")[0],
      passwordHash,
      // 主管理员给 1TB 占位（代码层仍永久豁免，此值仅作展示）
      quotaBytes: email === "cymcmx@outlook.com" ? 1099511627776 : 1073741824,
    });
  } catch (err) {
    // 并发注册同一 email 时，上面的「查」会双双查不到，
    // 第二个 INSERT 撞 email 唯一约束 → 未捕获的 SQLite 错误会变成 500。
    // 这里把它翻译成与串行路径一致的 409，排障方向才对。
    const msg = String((err as Error)?.message ?? err);
    if (/UNIQUE constraint failed: users\.email/i.test(msg)) {
      return NextResponse.json({ error: "email_exists" }, { status: 409 });
    }
    throw err;
  }
  return NextResponse.json({ ok: true }, { status: 201 });
}
