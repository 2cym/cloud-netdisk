import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { users } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

type Action = "ban" | "unban" | "promote" | "demote" | "set_quota";

const ACTIONS: readonly Action[] = ["ban", "unban", "promote", "demote", "set_quota"];

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_users_write");
  if (!authz.ok) return authz.response;
  const { db, userId, e, email } = authz.ctx;
  const actor = { id: userId, email };

  const body = (await req.json().catch(() => null)) as {
    action?: Action;
    quotaBytes?: number;
  } | null;
  const action = body?.action;
  if (!action || !ACTIONS.includes(action)) {
    return NextResponse.json({ error: "invalid_action" }, { status: 400 });
  }

  // 目标用户必须存在
  const target = await db
    .select({ id: users.id, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.id, params.id))
    .get();
  if (!target) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }

  // 主管理员防暴政：封禁 / 降级 / 调整配额一律拦截（邮箱为准，不依赖 role 字段是否被误改）
  if (
    isMainAdmin(target.email) &&
    (action === "ban" || action === "demote" || action === "set_quota")
  ) {
    return NextResponse.json(
      { error: "main_admin_protected" },
      { status: 403 },
    );
  }

  // 不能封禁/降级自己，避免把自己锁在后台外
  if (target.id === userId && (action === "ban" || action === "demote")) {
    return NextResponse.json(
      { error: action === "ban" ? "cannot_ban_self" : "cannot_demote_self" },
      { status: 400 },
    );
  }

  if (action === "set_quota") {
    const quotaBytes = Math.floor(Number(body?.quotaBytes));
    if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
      return NextResponse.json({ error: "invalid_quota" }, { status: 400 });
    }
    await db
      .update(users)
      .set({ quotaBytes })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(e, actor, AUDIT_ACTIONS.userQuotaUpdate, params.id, {
      targetEmail: target.email,
      quotaBytes,
    });
    return NextResponse.json({ ok: true, quotaBytes });
  }

  if (action === "ban" || action === "unban") {
    const isBanned = action === "ban";
    await db
      .update(users)
      .set({ isBanned })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(
      e,
      actor,
      isBanned ? AUDIT_ACTIONS.userBan : AUDIT_ACTIONS.userUnban,
      params.id,
      { targetEmail: target.email },
    );
    return NextResponse.json({ ok: true, isBanned });
  }

  const role = action === "promote" ? "admin" : "user";
  await db.update(users).set({ role }).where(eq(users.id, params.id)).run();
  await writeAuditLog(
    e,
    actor,
    action === "promote" ? AUDIT_ACTIONS.userPromote : AUDIT_ACTIONS.userDemote,
    params.id,
    { targetEmail: target.email, role },
  );
  return NextResponse.json({ ok: true, role });
}
