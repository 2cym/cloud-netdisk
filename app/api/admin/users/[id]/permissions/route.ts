import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { users } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import {
  PERMISSIONS,
  parsePermissions,
  parsePermissionState,
  serializePermissionAssignment,
  type Permission,
} from "@/lib/permissions";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

/**
 * 细粒度权限管理（RBAC）：仅 super_admin（主管理员）可调用。
 * GET  读取目标用户权限数组
 * POST 覆盖目标用户权限数组（主管理员自身不可被修改）
 */

export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_users_write");
  if (!authz.ok) return authz.response;
  if (!isMainAdmin(authz.ctx.email)) {
    return NextResponse.json({ error: "super_admin_only" }, { status: 403 });
  }
  const { db } = authz.ctx;

  const target = await db
    .select({ email: users.email, permissions: users.permissions })
    .from(users)
    .where(eq(users.id, params.id))
    .get();
  if (!target) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }

  return NextResponse.json({
    permissions: parsePermissions(target.permissions),
    // 四态之一，供前端区分「从未配置」与「显式无权限」
    permissionsState: parsePermissionState(target.permissions).kind,
    isMainAdmin: isMainAdmin(target.email),
  });
}

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_users_write");
  if (!authz.ok) return authz.response;
  if (!isMainAdmin(authz.ctx.email)) {
    return NextResponse.json({ error: "super_admin_only" }, { status: 403 });
  }
  const { db, e, userId: actorId, email: actorEmail } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    permissions?: string[];
  } | null;
  if (!Array.isArray(body?.permissions)) {
    return NextResponse.json({ error: "invalid_permissions" }, { status: 400 });
  }
  // 只接受合法权限枚举，忽略其余输入
  const next = body.permissions.filter((p): p is Permission =>
    (PERMISSIONS as readonly string[]).includes(p),
  );

  const target = await db
    .select({ email: users.email, permissions: users.permissions })
    .from(users)
    .where(eq(users.id, params.id))
    .get();
  if (!target) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }
  // 最高规则：主管理员账号的权限不可被任何人修改
  if (isMainAdmin(target.email)) {
    return NextResponse.json({ error: "main_admin_protected" }, { status: 403 });
  }

  const before = parsePermissions(target.permissions);
  const beforeState = parsePermissionState(target.permissions).kind;

  // 空集合写哨兵而不是 '[]'：'[]' 的含义是「从未配置」（等同全部权限），
  // 若继续用它表示「无权限」，清空权限就会静默变成授予全部权限。
  // 修复记录：第四阶段安全审计 S-2。
  await db
    .update(users)
    .set({ permissions: serializePermissionAssignment(next) })
    .where(eq(users.id, params.id))
    .run();

  await writeAuditLog(
    e,
    { id: actorId, email: actorEmail },
    AUDIT_ACTIONS.userPermissionsUpdate,
    params.id,
    {
      targetEmail: target.email,
      before,
      after: next,
      beforeState,
      afterState: next.length === 0 ? "explicit-none" : "granted",
    },
  );

  return NextResponse.json({
    ok: true,
    permissions: next,
    permissionsState: next.length === 0 ? "explicit-none" : "granted",
  });
}
