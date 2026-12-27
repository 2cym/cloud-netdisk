import { isMainAdmin } from "@/lib/roles";

/**
 * 细粒度权限（RBAC，读写分离）。存储：users.permissions 为 JSON 字符串数组。
 * 主管理员（cymcmx@outlook.com）硬编码拥有全部权限，且后端拦截
 * 任何针对其账号的权限降级（见 app/api/admin/users/[id]/permissions）。
 *
 * 规则：
 * - 拥有 `_write` 自动隐含对应 `_read`（见 hasPermission）；
 * - 旧版模块级权限（manage_users 等）在 parse 时自动展开为 read+write 对。
 *
 * 权限状态的四态模型（第四阶段安全审计 S-2 修复）：
 * 旧实现把「permissions 是空数组」一律解释为「全部权限」，
 * 于是「清空权限」与「权限数据损坏」都会静默授予全部权限，
 * 而管理界面却显示「无权限」——显示与执行相反。
 * 现在用显式哨兵把「从未配置」与「显式无权限」区分开：
 *
 * | 状态            | 库里的值                       | 判定                |
 * |-----------------|--------------------------------|---------------------|
 * | legacy-unset    | `[]`（0007 迁移回填的默认值）   | 全部权限（向后兼容）|
 * | explicit-none   | `["__none__"]`                 | 无任何权限          |
 * | granted         | `["manage_nodes_read", ...]`    | 精确匹配            |
 * | invalid         | 非法 JSON / 非数组 / 未知项    | 无任何权限（保守）  |
 *
 * legacy-unset 之所以仍按全部权限处理，是为了**不破坏存量账号**：
 * users.permissions 列由 0007 迁移以 DEFAULT '[]' NOT NULL 引入，
 * 所有从未显式配置过权限的历史管理员行内值都是 '[]'。
 * 这些账号由主管理员在界面上逐个重新保存后，会自动落成 explicit-none 或 granted，
 * 不需要任何数据迁移即可收敛到全 fail-closed。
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

/**
 * 「显式无权限」哨兵。
 * 写入 users.permissions 时用它表示「这个账号一个权限都没有」，
 * 从而与 legacy-unset（`'[]'`，含义是「从未配置过」）区分开。
 */
export const NO_PERMISSION = "__none__" as const;

/**
 * 写库用的权限序列化。
 *
 * 与 serializePermissions 的区别：空集合写成哨兵 `["__none__"]` 而不是 `[]`。
 * 两者用途不同，不能混用：
 * - serializePermissions → 用于**会话/JWT 载荷**，必须保持原样以免改变语义；
 * - serializePermissionAssignment → 用于**写入 users.permissions 列**，
 *   必须把「空集合」表达成显式状态，否则又会退回「空 = 全部权限」。
 */
export function serializePermissionAssignment(perms: readonly Permission[]): string {
  if (perms.length === 0) return JSON.stringify([NO_PERMISSION]);
  return JSON.stringify([...perms]);
}

/** 权限状态：把「从未配置 / 显式无权限 / 已配置 / 数据非法」区分开。 */
export type PermissionState =
  | { kind: "legacy-unset" }
  | { kind: "explicit-none" }
  | { kind: "granted"; perms: Permission[] }
  | { kind: "invalid" };

export type PermissionStateKind = PermissionState["kind"];

/**
 * 解析权限列的原始字符串 → 四态。
 * 纯函数、无副作用，供服务端鉴权与前端展示共用，保证两边判定同源。
 */
export function parsePermissionState(
  raw: string | null | undefined,
): PermissionState {
  // NULL / undefined：列不存在（理论上不会发生，列是 NOT NULL），按「从未配置」处理
  if (raw === null || raw === undefined) return { kind: "legacy-unset" };
  const text = raw.trim();
  if (text === "") return { kind: "invalid" };

  let arr: unknown;
  try {
    arr = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!Array.isArray(arr)) return { kind: "invalid" };

  // 哨兵优先：即使同时混进了别的权限项，也一律按「显式无权限」处理（保守方向）
  if (arr.some((p) => p === NO_PERMISSION)) return { kind: "explicit-none" };

  const perms = parsePermissions(text);
  if (perms.length === 0) {
    // 空数组 = 0007 迁移回填的「从未配置」；非空但全是未知项 = 配置损坏
    return arr.length === 0 ? { kind: "legacy-unset" } : { kind: "invalid" };
  }
  return { kind: "granted", perms };
}

/**
 * 会话 / JWT 里携带的权限载荷。
 *
 * 主管理员 → 全部权限；其余 → **数据库原始字符串**（保真）。
 * 携带原始字符串而不是重新序列化，是为了让客户端与服务端用同一份数据判定，
 * 避免出现「界面显示无权限、后端却放行」这类显示与执行相反的情况。
 */
export function sessionPermissionsPayload(
  email: string | null | undefined,
  raw: string | null | undefined,
): string {
  if (isMainAdmin(email)) return serializePermissions([...PERMISSIONS]);
  return raw ?? serializePermissionAssignment([]);
}

/**
 * 解析 JWT 里携带的权限快照（会话回填）。
 *
 * 【为什么必须单独抽成纯函数】
 * `lib/auth.ts` 的 jwt callback 里有一段「老会话自愈」逻辑：
 * 本次升级之前签发的 token 里没有 `permissions` 字段，
 * 需要在解码时从数据库回填一次并写回 JWT。
 * 那段逻辑内联在 next-auth callback 里**无法被单元测试**，
 * 于是「老会话是否真的自愈」「空串这类无效值怎么处理」全都没有判别力。
 * 抽成纯函数后，这两点都能被直接断言。
 *
 * 【规则】
 * - token 里已有**有效**的权限字符串（trim 后非空）→ 原样保留。
 *   包括 `'[]'`（legacy-unset，兼容语义不变）与 `'not-json'`（数据损坏，
 *   保持 fail-closed，不得用数据库值掩盖「这份数据是坏的」这一事实）。
 * - token 里缺失 / 空串 / 纯空白 → 从数据库回填：
 *   主管理员 → 全部权限；其余 → 数据库原始值；数据库也缺失 → 显式哨兵（fail-closed）。
 *
 * 【为什么空串也要回填，而不是保留】
 * 空串既不是合法授权，也不是合法的 legacy 快照，而是一个**无效值**。
 * 若保留空串：客户端会判成 `invalid` → 无权限，而服务端按数据库判定 → 有权限，
 * 于是出现「界面显示无权、后端却放行」的**反向事故**（与 A-1 同类）。
 * 回填数据库值正是让客户端与权威判定重新一致。
 */
export function resolveTokenPermissions(
  tokenPermissions: string | null | undefined,
  email: string | null | undefined,
  dbPermissions: string | null | undefined,
): string {
  if (typeof tokenPermissions === "string" && tokenPermissions.trim() !== "") {
    return tokenPermissions;
  }
  return sessionPermissionsPayload(email, dbPermissions);
}

type PermissibleUser = {
  email?: string | null;
  role?: string | null;
  permissions?: string | null;
};

/**
 * 权限判定（数据库快照为准）：
 * - 主管理员：永远 true；
 * - 非 admin 角色：永远 false（**早于**任何权限解析，普通用户无法因权限数据异常而提权）；
 * - 显式无权限（哨兵）：false；
 * - 权限数据非法（坏 JSON / 非数组 / 未知项）：false（**fail-closed**）；
 * - 从未配置（legacy `'[]'`）：true（旧版管理员兼容，零破坏；主管理员可在界面上逐个重新保存以收敛）；
 * - 拥有 `_write` 自动隐含对应 `_read`；
 * - 其余按数组精确匹配。
 */
export function hasPermission(
  user: PermissibleUser,
  permission: Permission,
): boolean {
  if (isMainAdmin(user.email)) return true;
  if (user.role !== "admin") return false;

  const state = parsePermissionState(user.permissions);
  switch (state.kind) {
    case "explicit-none":
      return false;
    case "invalid":
      // 权限数据损坏时保守拒绝，并交由审计日志/盘点暴露问题，而不是静默放行
      return false;
    case "legacy-unset":
      return true; // 旧版管理员兼容
    case "granted": {
      if (state.perms.includes(permission)) return true;
      if (permission.endsWith("_read")) {
        const write = `${permission.slice(0, -"_read".length)}_write` as Permission;
        return state.perms.includes(write);
      }
      return false;
    }
  }
}
