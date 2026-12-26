/**
 * 第四阶段复审 S-6：可切换角色的鉴权测试替身。
 *
 * 为什么需要它：
 * 旧替身把会话写死成「主管理员 + 空权限数组」，于是
 *   - `isMainAdmin()` 恒真 → `hasPermission()` 直接短路返回 true；
 *   - `permissions = '[]'` 又会命中 lib/permissions.ts 的 fail-open 分支。
 * 两条路径叠加的结果是：**任何被测接口的权限判定都必然通过**，
 * 401 / 403 拒绝分支从未被执行过。第四阶段安全审计 S-6 记为测试缺口。
 *
 * 本替身把「谁在操作」变成可切换状态，并且用**非主管理员邮箱** +
 * **非空权限数组**来表达角色，从而真正走到 hasPermission 的精确匹配分支。
 *
 * 注意：这里刻意不依赖 `permissions = '[]'` 表达「无权限」——
 * 该语义受 S-2（fail-open）影响，属于独立缺陷，本轮不修。
 * 「无管理员权限」用 `role = 'user'` 表达，不受 S-2 影响。
 */
import { mock } from "node:test";

export type AuthRole =
  | "unauthenticated"
  | "main-admin"
  | "admin-write"
  | "admin-read"
  | "admin-banned"
  | "plain-user";

export type AuthFixture = {
  id: string;
  email: string;
  name: string;
  role: "admin" | "user";
  isBanned: 0 | 1;
  permissions: string;
};

/**
 * 各角色对应的 users 表行。
 * 这些行必须由测试文件插入数据库——鉴权最终以**数据库快照**为准
 * （见 lib/authz.ts 的 requirePermission：它重新查库取 role/permissions/isBanned）。
 */
export const AUTH_FIXTURES: Record<Exclude<AuthRole, "unauthenticated">, AuthFixture> = {
  "main-admin": {
    id: "fx-main-admin",
    email: "cymcmx@outlook.com",
    name: "主管理员",
    role: "admin",
    isBanned: 0,
    permissions: "[]",
  },
  "admin-write": {
    id: "fx-admin-write",
    email: "ops-writer@example.com",
    name: "存储读写管理员",
    role: "admin",
    isBanned: 0,
    permissions: '["manage_nodes_write"]',
  },
  "admin-read": {
    id: "fx-admin-read",
    email: "ops-reader@example.com",
    name: "存储只读管理员",
    role: "admin",
    isBanned: 0,
    permissions: '["manage_nodes_read"]',
  },
  "admin-banned": {
    id: "fx-admin-banned",
    email: "ops-banned@example.com",
    name: "被封禁管理员",
    role: "admin",
    isBanned: 1,
    permissions: '["manage_nodes_write"]',
  },
  "plain-user": {
    id: "fx-plain-user",
    email: "plain@example.com",
    name: "普通用户",
    role: "user",
    isBanned: 0,
    permissions: '["manage_nodes_read"]',
  },
};

/** 当前操作者。unauthenticated = 没有会话（auth() 返回 null）。 */
const session = { role: "unauthenticated" as AuthRole, rawUserId: null as string | null };

/**
 * 注册 @/lib/auth 的模块替身。
 * **必须在导入被测路由之前调用**（与既有测试的 mock.module 用法一致）。
 */
export function installAuthSessionStub(): void {
  mock.module("@/lib/auth", {
    namedExports: {
      createAuth: () => ({
        auth: async () => {
          // actAsUserId：直接指定 users 表的行 id（用于构造任意权限状态的账号）
          if (session.rawUserId) {
            return {
              user: {
                id: session.rawUserId,
                email: `raw-${session.rawUserId}@example.com`,
                name: session.rawUserId,
                role: "admin",
              },
            };
          }
          if (session.role === "unauthenticated") return null;
          const fx = AUTH_FIXTURES[session.role];
          return {
            user: {
              id: fx.id,
              email: fx.email,
              name: fx.name,
              role: fx.role,
            },
          };
        },
      }),
    },
  });
}

/** 切换当前操作者。 */
export function actAs(role: AuthRole): void {
  session.role = role;
  session.rawUserId = null;
}

/**
 * 直接以某个 users 表行 id 身份操作。
 * 用于构造任意权限状态（legacy-unset / explicit-none / invalid）的账号。
 */
export function actAsUserId(id: string | null): void {
  session.role = "unauthenticated";
  session.rawUserId = id;
}

/** 退出登录。 */
export function signOut(): void {
  session.role = "unauthenticated";
  session.rawUserId = null;
}

/** 当前操作者（供断言使用）。 */
export function currentRole(): AuthRole {
  return session.role;
}

/**
 * 把所有角色的 users 行插入数据库。
 * @param db      node:sqlite 的 DatabaseSync
 * @param columns 与 users 表一致的插入器；默认按 AUTH_FIXTURES 的字段顺序
 */
export function insertAuthFixtures(
  db: {
    prepare(sql: string): { run(...args: any[]): unknown };
  },
): void {
  const stmt = db.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, 'not-used-in-these-tests', ?, ?, 1073741824, ?, ?)`,
  );
  for (const fx of Object.values(AUTH_FIXTURES)) {
    stmt.run(
      fx.id,
      fx.name,
      fx.email,
      fx.role,
      fx.isBanned,
      fx.permissions,
      `sk_${fx.id}`,
    );
  }
}
