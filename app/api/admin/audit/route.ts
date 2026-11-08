import { NextResponse } from "next/server";
import { desc, eq, and, type SQL } from "drizzle-orm";
import { auditLogs } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import { AUDIT_ACTION_LABELS } from "@/lib/audit";

export const runtime = "nodejs";

/**
 * 审计日志查询：仅 super_admin（主管理员）可访问。
 * Query 参数：
 *   action  按动作精确筛选，如 user.ban
 *   limit   返回条数，默认 100，上限 500
 */
export async function GET(req: Request) {
  const authz = await requirePermission("manage_users_read");
  if (!authz.ok) return authz.response;
  if (!isMainAdmin(authz.ctx.email)) {
    return NextResponse.json({ error: "super_admin_only" }, { status: 403 });
  }
  const { db } = authz.ctx;

  const url = new URL(req.url);
  const action = url.searchParams.get("action")?.trim() ?? "";
  const limitRaw = Number(url.searchParams.get("limit"));
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(Math.floor(limitRaw), 1), 500)
    : 100;

  const where: SQL | undefined = action ? eq(auditLogs.action, action) : undefined;

  const rows = await db
    .select()
    .from(auditLogs)
    .where(where ? and(where) : undefined)
    .orderBy(desc(auditLogs.createdAt))
    .limit(limit)
    .all();

  return NextResponse.json({
    logs: rows.map((r) => ({
      id: r.id,
      userId: r.userId,
      userEmail: r.userEmail,
      action: r.action,
      actionLabel: AUDIT_ACTION_LABELS[r.action] ?? r.action,
      targetId: r.targetId,
      details: r.details,
      createdAt: r.createdAt?.toISOString() ?? null,
    })),
    actions: Object.entries(AUDIT_ACTION_LABELS).map(([value, label]) => ({
      value,
      label,
    })),
  });
}
