import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { users, files } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import { parsePermissions, parsePermissionState } from "@/lib/permissions";

export const runtime = "nodejs";

export async function GET() {
  const authz = await requirePermission("manage_users_read");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  // 全部用户
  const all = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
      isBanned: users.isBanned,
      quotaBytes: users.quotaBytes,
      permissions: users.permissions,
    })
    .from(users)
    .all();

  // 每人已用空间（未删除文件大小之和）
  const usedRows = await db
    .select({
      userId: files.userId,
      used: sql<number>`coalesce(sum(${files.size}), 0)`,
    })
    .from(files)
    .where(eq(files.isDeleted, false))
    .groupBy(files.userId)
    .all();
  const usedMap = new Map(usedRows.map((r) => [r.userId, Number(r.used) || 0]));

  const usersOut = all.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    isBanned: Boolean(u.isBanned),
    isMainAdmin: isMainAdmin(u.email),
    usedBytes: usedMap.get(u.id) ?? 0,
    quotaBytes: Number(u.quotaBytes ?? 0),
    permissions: parsePermissions(u.permissions),
    // 四态之一：legacy-unset 表示「从未配置过」，后端仍按全部权限对待，
    // 与前端显示的「无权限」相反——必须让界面能看见这个差异。
    permissionsState: parsePermissionState(u.permissions).kind,
  }));

  return NextResponse.json({ users: usersOut });
}
