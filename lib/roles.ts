/**
 * 纯函数角色判定（无任何 import，供 lib/auth.ts 与 lib/authz.ts 共用，避免循环依赖）。
 */

export type Role = "user" | "admin";

/** 硬编码主管理员：不可封禁、不可降级、不可删除 */
export const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";

/** 邮箱白名单：命中即视为管理员（数据库 role 被误改也不会失去后台权限） */
export const ADMIN_EMAILS: ReadonlySet<string> = new Set([MAIN_ADMIN_EMAIL]);

export function normalizeEmail(email: string | null | undefined) {
  return (email ?? "").trim().toLowerCase();
}

export function isMainAdmin(email: string | null | undefined) {
  return normalizeEmail(email) === MAIN_ADMIN_EMAIL;
}

/** 数据库 role 或白名单任一命中即为管理员 */
export function isAdminRole(
  role: string | null | undefined,
  email: string | null | undefined,
): boolean {
  return role === "admin" || ADMIN_EMAILS.has(normalizeEmail(email));
}

/** 归一化后的角色，用于 JWT 快照，保证前端与后端判定一致 */
export function effectiveRole(
  role: string | null | undefined,
  email: string | null | undefined,
): Role {
  return isAdminRole(role, email) ? "admin" : "user";
}
