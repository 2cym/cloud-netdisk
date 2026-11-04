import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { users } from "@/drizzle/schema";
import { requireAdmin } from "@/lib/admin";

export const runtime = "nodejs";

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { db, userId } = await requireAdmin();

  const body = (await req.json().catch(() => null)) as {
    action?: "ban" | "unban";
  } | null;
  if (body?.action !== "ban" && body?.action !== "unban") {
    return NextResponse.json({ error: "invalid_action" }, { status: 400 });
  }

  // 目标用户必须存在
  const target = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, params.id))
    .get();
  if (!target) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }

  // 不能封禁自己，避免把自己锁在后台外
  if (body.action === "ban" && target.id === userId) {
    return NextResponse.json({ error: "cannot_ban_self" }, { status: 400 });
  }

  await db
    .update(users)
    .set({ isBanned: body.action === "ban" })
    .where(eq(users.id, params.id))
    .run();

  return NextResponse.json({ ok: true, isBanned: body.action === "ban" });
}