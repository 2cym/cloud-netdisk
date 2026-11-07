import { isMainAdmin } from "@/lib/roles";

/**
 * 细粒度权限（RBAC，读写分离）。存储：users.permissions 为 JSON 字符串数组。
 * 主管理员（cymcmx@outlook.com）硬编码拥有全部权限，且后端拦截
 * 任何针对其账号的权限降级（见 app/api/admin/users/[id]/permissions）。
 *
 * 规则：
 * - 拥有 `_write` 自动隐含对应 `_read`（见 hasPermission）；
 * - 旧版模块级权限（manage_users 等）在 parse 时自动展开为 read+write 对。
 */

export const PERMISSIONS = [
  "manage_users_read",
  "manage_users_write",
  "manage_nodes_read",
  "manage_nodes_write",
  "use_custom_wallpaper",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_LABELS: Record<Permission, string> = {
  manage_users_read: "人员管理（只读）",
  manage_users_write: "人员管理（读写）",
  manage_nodes_read: "存储节点（只读）",
  manage_nodes_write: "存储节点（读写）",
  use_custom_wallpaper: "自定义壁纸权限",
};

/** 旧版模块级权限 → 新版读写对（向后兼容；manage_shares 已随功能下线而废弃） */
const LEGACY_MAP: Record<string, Permission[]> = {
  manage_users: ["manage_users_read", "manage_users_write"],
  manage_nodes: ["manage_nodes_read", "manage_nodes_write"],
};

/** 按模块分组的权限（UI 单选"无/只读/读写"用）；全站分享已改为主管理员专属，不在此分配 */
export const PERMISSION_MODULES = [
  {
    key: "users",
    label: "人员管理",
    read: "manage_users_read",
    write: "manage_users_write",
  },
  {
    key: "nodes",
    label: "存储节点",
    read: "manage_nodes_read",
    write: "manage_nodes_write",
  },
] as const;

export type ModuleKey = (typeof PERMISSION_MODULES)[number]["key"];

export type ModuleLevel = "none" | "read" | "write";

/** 从权限数组反推某模块的级别（write 优先） */
export function moduleLevel(
  perms: readonly Permission[],
  mod: (typeof PERMISSION_MODULES)[number],
): ModuleLevel {
  if (perms.includes(mod.write)) return "write";
  if (perms.includes(mod.read)) return "read";
  return "none";
}

export function parsePermissions(raw: string | null | undefined): Permission[] {
  try {
    const arr: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(arr)) return [];
    const out = new Set<Permission>();
    for (const p of arr) {
      if (typeof p !== "string") continue;
      const legacy = LEGACY_MAP[p];
      if (legacy) {
        legacy.forEach((x) => out.add(x));
      } else if ((PERMISSIONS as readonly string[]).includes(p)) {
        out.add(p as Permission);
      }
    }
    return [...out];
  } catch {
    return [];
  }
}

export function serializePermissions(perms: readonly Permission[]): string {
  return JSON.stringify([...perms]);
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
 * - 拥有 `_write` 自动隐含对应 `_read`；
 * - 其余按数组精确匹配。
 */
export function hasPermission(
  user: PermissibleUser,
  permission: Permission,
): boolean {
  if (isMainAdmin(user.email)) return true;
  if (user.role !== "admin") return false;
  const perms = parsePermissions(user.permissions);
  if (perms.length === 0) return true; // 旧版管理员兼容
  if (perms.includes(permission)) return true;
  if (permission.endsWith("_read")) {
    const write = `${permission.slice(0, -"_read".length)}_write` as Permission;
    return perms.includes(write);
  }
  return false;
}
