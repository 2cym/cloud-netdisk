import { isMainAdmin } from "@/lib/roles";

/**
 * 细粒度权限（RBAC）。存储：users.permissions 为 JSON 字符串数组。
 * 主管理员（cymcmx@outlook.com）硬编码拥有全部权限，且后端拦截
 * 任何针对其账号的权限降级（见 app/api/admin/users/[id]/permissions）。
 */

export const PERMISSIONS = [
  "manage_users",
  "manage_nodes",
  "manage_shares",
  "use_custom_wallpaper",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  manage_users: "人员与配额管理",
  manage_nodes: "存储节点管理",
  manage_shares: "全站分享管理",
  use_custom_wallpaper: "自定义壁纸权限",
};

export function parsePermissions(raw: string | null | undefined): Permission[] {
  try {
    const arr: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (p): p is Permission =>
        typeof p === "string" && (PERMISSIONS as readonly string[]).includes(p),
    );
  } catch {
    return [];
  }
}

export function serializePermissions(perms: Permission[]): string {
  return JSON.stringify(perms);
}

type PermissibleUser = {
  email?: string | null;
  role?: string | null;
  permissions?: string | null;
};

/**
 * 权限判定（数据库快照为准）：
 * - 主管理员：永远 true；
 * - admin 角色且 permissions 为空数组：视为旧版账号，默认全权限（向后兼容）；
 * - 其余：permissions 数组包含该权限才放行。
 */
export function hasPermission(
  user: PermissibleUser,
  permission: Permission,
): boolean {
  if (isMainAdmin(user.email)) return true;
  if (user.role !== "admin") return false;
  const perms = parsePermissions(user.permissions);
  if (perms.length === 0) return true; // 旧版管理员兼容
  return perms.includes(permission);
}
