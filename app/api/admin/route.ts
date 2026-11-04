import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";

export const runtime = "nodejs";

// 允许直接通过的管理员邮箱（硬编码白名单）
const ADMIN_EMAILS = new Set(["cymcmx@outlook.com"]);

async function resolveAdmin() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  const userId = session?.user?.id ?? null;
  return { e, userId };
}

export async function GET() {
  const { e, userId } = await resolveAdmin();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 服务端强校验：role === 'admin' 或邮箱命中白名单（以 DB 记录的邮箱为准）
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
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  return NextResponse.json({ ok: true, admin: true });
}