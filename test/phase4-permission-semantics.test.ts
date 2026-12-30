/**
 * 第四阶段复审 · S-2：`lib/permissions.ts` 权限语义回归测试。
 *
 * 背景：
 * 旧实现把「permissions 是空数组」一律解释为「全部权限」，
 * 于是「清空权限」与「权限数据损坏」都会静默授予全部权限，
 * 而管理界面却显示「无权限」——**显示与执行相反**。
 * 更糟的是「提升为管理员」只改 role 不改 permissions，
 * 而新注册用户的 permissions 默认就是 '[]'，
 * 于是「提升为管理员」实际等于「授予超级管理员」。
 *
 * 本轮修复引入四态模型（legacy-unset / explicit-none / granted / invalid），
 * 并让写路径把「空集合」表达成显式哨兵，使新产生的状态不再有歧义。
 *
 * 测试栈：真实迁移 SQL + 真实 node:sqlite + 真实路由 + 真实鉴权实现
 * （只替换会话来源 @/lib/auth）。全程不接触生产 D1，不消耗真实 B2 额度。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";
import type { Permission } from "../lib/permissions.ts";
import {
  actAs,
  actAsUserId,
  insertAuthFixtures,
  installAuthSessionStub,
} from "./helpers/auth-session.ts";

const state: { env: any } = { env: null };

installAuthSessionStub();

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

const usersRoute = await import("../app/api/admin/users/route.ts");
const userIdRoute = await import("../app/api/admin/users/[id]/route.ts");
const permRoute = await import("../app/api/admin/users/[id]/permissions/route.ts");
const nodesRoute = await import("../app/api/admin/nodes/route.ts");

const {
  PERMISSIONS,
  NO_PERMISSION,
  parsePermissionState,
  serializePermissions,
  serializePermissionAssignment,
  sessionPermissionsPayload,
  hasPermission,
} = await import("../lib/permissions.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, "..", "drizzle", "migrations");

const ALL = PERMISSIONS as readonly Permission[];

/** 各种权限状态的账号 id */
const ID_LEGACY = "s2-legacy-admin"; // role=admin, permissions='[]'（存量「从未配置」）
const ID_NONE = "s2-none-admin"; // role=admin, permissions='["__none__"]'
const ID_BAD = "s2-bad-admin"; // role=admin, permissions='not-json'（损坏）
const ID_GRANTED = "s2-granted-admin"; // role=admin, permissions='["manage_nodes_read"]'
const ID_NEWUSER = "s2-new-user"; // role=user（待提升）
const ID_PLAIN = "s2-plain-user"; // role=user

let sqlite: DatabaseSync;

function insertUser(
  id: string,
  email: string,
  role: "admin" | "user",
  permissions: string,
  isBanned = 0,
) {
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, 'x', ?, ?, 1073741824, ?, ?)`,
    )
    .run(id, id, email, role, isBanned, permissions, `sk_${id}`);
}

function permsOf(id: string): string {
  return (sqlite.prepare("SELECT permissions FROM users WHERE id = ?").get(id) as any)
    .permissions as string;
}

function setPerms(id: string, permissions: string) {
  sqlite.prepare("UPDATE users SET permissions = ? WHERE id = ?").run(permissions, id);
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, migrationsDir);
  insertAuthFixtures(sqlite);

  insertUser(ID_LEGACY, "legacy-ops@example.com", "admin", "[]");
  insertUser(ID_NONE, "none-ops@example.com", "admin", JSON.stringify([NO_PERMISSION]));
  insertUser(ID_BAD, "bad-ops@example.com", "admin", "not-json");
  insertUser(ID_GRANTED, "granted-ops@example.com", "admin", '["manage_nodes_read"]');
  insertUser(ID_NEWUSER, "newbie@example.com", "user", "[]");
  insertUser(ID_PLAIN, "plain2@example.com", "user", '["manage_nodes_read"]');

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: "https://s3.us-west-004.backblazeb2.com",
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak-a",
    B2_SECRET_ACCESS_KEY: "sk-a",
    B2_BUCKET_NAME: "bucket-a",
    B2_USAGE_TRACKING: "false",
  };
});

after(() => {
  sqlite?.close();
});

// ===========================================================================
// A. 纯函数：四态解析
// ===========================================================================

test("A1 parsePermissionState：四态判定表", () => {
  const cases: Array<[string, string | null | undefined, string]> = [
    ["NULL", null, "legacy-unset"],
    ["undefined", undefined, "legacy-unset"],
    ['空字符串 ""', "", "invalid"],
    ['"[]"（0007 迁移回填的默认值）', "[]", "legacy-unset"],
    ['"[ ]"（等价空数组）', "[ ]", "legacy-unset"],
    ['["__none__"]（显式无权限哨兵）', JSON.stringify([NO_PERMISSION]), "explicit-none"],
    [
      '["__none__","manage_nodes_read"]（哨兵优先）',
      JSON.stringify([NO_PERMISSION, "manage_nodes_read"]),
      "explicit-none",
    ],
    ['["manage_nodes_read"]', '["manage_nodes_read"]', "granted"],
    ['["manage_nodes_write"]', '["manage_nodes_write"]', "granted"],
    ["not-json（损坏）", "not-json", "invalid"],
    ['"{}"（JSON 对象）', "{}", "invalid"],
    ['"null"（JSON null）', "null", "invalid"],
    ['"manage_nodes_read"（裸字符串）', '"manage_nodes_read"', "invalid"],
    ['["bogus_permission"]（只有未知项）', '["bogus_permission"]', "invalid"],
    ['["manage_nodes_read","bogus"]（部分未知）', '["manage_nodes_read","bogus"]', "granted"],
  ];
  for (const [label, raw, expect] of cases) {
    assert.equal(parsePermissionState(raw).kind, expect, `${label} 应判为 ${expect}`);
  }
});

test("A2 parsePermissionState：granted 态要带出实际权限集合", () => {
  const st = parsePermissionState('["manage_nodes_read"]');
  assert.equal(st.kind, "granted");
  if (st.kind === "granted") {
    assert.deepEqual(st.perms, ["manage_nodes_read"]);
  }
});

// ===========================================================================
// B. 纯函数：hasPermission 的判定矩阵
// ===========================================================================

test("B1 hasPermission：主管理员恒通过（不受任何权限状态影响）", () => {
  for (const raw of ["[]", '["__none__"]', "not-json", '["manage_nodes_read"]']) {
    for (const p of ALL) {
      assert.equal(
        hasPermission({ email: "cymcmx@outlook.com", role: "admin", permissions: raw }, p),
        true,
        `主管理员在 permissions=${raw} 下仍应拥有 ${p}`,
      );
    }
  }
});

test("B2 hasPermission：非 admin 角色一律拒绝（不因权限数据异常而提权）", () => {
  for (const raw of ["[]", '["__none__"]', "not-json", '["manage_users_write"]']) {
    for (const p of ALL) {
      assert.equal(
        hasPermission({ email: "someone@example.com", role: "user", permissions: raw }, p),
        false,
        `role=user 在 permissions=${raw} 下不应拥有 ${p}`,
      );
    }
  }
});

test("B3 hasPermission：explicit-none 一律拒绝（S-2 核心修复点）", () => {
  for (const p of ALL) {
    assert.equal(
      hasPermission(
        { email: "ops@example.com", role: "admin", permissions: JSON.stringify([NO_PERMISSION]) },
        p,
      ),
      false,
      `显式无权限的账号不应拥有 ${p}`,
    );
  }
});

test("B4 hasPermission：权限数据非法一律拒绝（fail-closed）", () => {
  for (const raw of ["not-json", "", "{}", "null", '["bogus"]']) {
    for (const p of ALL) {
      assert.equal(
        hasPermission({ email: "ops@example.com", role: "admin", permissions: raw }, p),
        false,
        `权限数据非法（${raw}）时应拒绝 ${p}`,
      );
    }
  }
});

test("B5 hasPermission：legacy-unset 仍按全部权限处理（存量零破坏）", () => {
  for (const p of ALL) {
    assert.equal(
      hasPermission({ email: "ops@example.com", role: "admin", permissions: "[]" }, p),
      true,
      `存量「从未配置」的管理员仍应拥有 ${p}（零破坏兼容）`,
    );
  }
});

test("B6 hasPermission：granted 态精确匹配，且写权限隐含读权限", () => {
  const readOnly = { email: "ops@example.com", role: "admin", permissions: '["manage_nodes_read"]' };
  assert.equal(hasPermission(readOnly, "manage_nodes_read"), true);
  assert.equal(hasPermission(readOnly, "manage_nodes_write"), false);
  assert.equal(hasPermission(readOnly, "manage_users_read"), false);
  assert.equal(hasPermission(readOnly, "use_custom_wallpaper"), false);

  const writer = { email: "ops@example.com", role: "admin", permissions: '["manage_nodes_write"]' };
  assert.equal(hasPermission(writer, "manage_nodes_write"), true);
  assert.equal(hasPermission(writer, "manage_nodes_read"), true, "写权限必须隐含读权限");
});

// ===========================================================================
// C. 纯函数：序列化
// ===========================================================================

test("C1 serializePermissionAssignment：空集合写哨兵，DB 里不再产生歧义的 '[]'", () => {
  assert.equal(serializePermissionAssignment([]), JSON.stringify([NO_PERMISSION]));
  assert.equal(
    serializePermissionAssignment(["manage_nodes_read"]),
    '["manage_nodes_read"]',
  );
});

test("C2 serializePermissions 保持原语义（会话/JWT 路径不得被改动）", () => {
  assert.equal(serializePermissions([]), "[]");
  assert.equal(serializePermissions(["manage_nodes_read"]), '["manage_nodes_read"]');
});

test("C3 sessionPermissionsPayload：主管理员给全部，其余原样透传", () => {
  const main = sessionPermissionsPayload("cymcmx@outlook.com", "[]");
  assert.deepEqual(JSON.parse(main), [...ALL]);

  // 非主管理员：必须原样携带数据库字符串，否则客户端与服务端会算出不同状态
  assert.equal(sessionPermissionsPayload("ops@example.com", "[]"), "[]");
  assert.equal(
    sessionPermissionsPayload("ops@example.com", JSON.stringify([NO_PERMISSION])),
    JSON.stringify([NO_PERMISSION]),
  );
  assert.equal(sessionPermissionsPayload("ops@example.com", "not-json"), "not-json");
});

// ===========================================================================
// D. 集成：权限写入路径
// ===========================================================================

test("D1 权限管理 API：清空权限 → 写入哨兵 → 目标账号立即失去全部管理权限", async () => {
  actAs("main-admin");
  const res = await permRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_GRANTED}/permissions`, {
      method: "POST",
      body: JSON.stringify({ permissions: [] }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: ID_GRANTED } },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.permissionsState, "explicit-none");

  // 库里必须是哨兵，而不是 '[]'（'[]' 的含义是「从未配置」= 全部权限）
  assert.equal(permsOf(ID_GRANTED), JSON.stringify([NO_PERMISSION]));

  // 目标账号现在没有任何管理权限
  actAsUserId(ID_GRANTED);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 403, "被清空权限的管理员不得再读节点列表");
});

test("D2 权限管理 API：设为只读 → 精确生效（读允许、写拒绝）", async () => {
  actAs("main-admin");
  const res = await permRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_GRANTED}/permissions`, {
      method: "POST",
      body: JSON.stringify({ permissions: ["manage_nodes_read"] }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: ID_GRANTED } },
  );
  assert.equal(res.status, 200);
  assert.equal(permsOf(ID_GRANTED), '["manage_nodes_read"]');

  actAsUserId(ID_GRANTED);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 200, "只读管理员必须仍能读节点列表");
});

test("D3 权限管理 API：GET 返回权限状态，界面才能区分「从未配置」与「显式无权限」", async () => {
  actAs("main-admin");
  const res = await permRoute.GET(
    new Request(`http://localhost/api/admin/users/${ID_LEGACY}/permissions`),
    { params: { id: ID_LEGACY } },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.permissionsState, "legacy-unset");
  assert.deepEqual(body.permissions, []);
});

test("D4 人员列表 API：每一行都带上权限状态", async () => {
  actAs("main-admin");
  const res = await usersRoute.GET();
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  const byId = new Map<string, any>(body.users.map((u: any) => [u.id, u]));
  assert.equal(byId.get(ID_LEGACY)?.permissionsState, "legacy-unset");
  assert.equal(byId.get(ID_NONE)?.permissionsState, "explicit-none");
  assert.equal(byId.get(ID_BAD)?.permissionsState, "invalid");
  assert.equal(byId.get(ID_GRANTED)?.permissionsState, "granted");
});

// ===========================================================================
// E. 集成：提升为管理员的路径
// ===========================================================================

test("E1 promote（未带 permissions）→ 落成显式无权限，绝不静默授予全部权限", async () => {
  actAs("main-admin");
  const res = await userIdRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_NEWUSER}`, {
      method: "POST",
      body: JSON.stringify({ action: "promote" }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: ID_NEWUSER } },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.role, "admin");
  assert.equal(body.permissionsConfigured, false, "未指定权限时必须提示尚未配置");

  // 关键：不得保留注册时的默认 '[]'（那等于全部权限）
  assert.equal(permsOf(ID_NEWUSER), JSON.stringify([NO_PERMISSION]));

  actAsUserId(ID_NEWUSER);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 403, "刚提升且未分配权限的账号不得拥有任何管理权限");
});

test("E2 promote（带 permissions）→ 按给定权限落定并立即生效", async () => {
  actAs("main-admin");
  const res = await userIdRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_NEWUSER}`, {
      method: "POST",
      body: JSON.stringify({ action: "promote", permissions: ["manage_nodes_read"] }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: ID_NEWUSER } },
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.permissionsConfigured, true);
  assert.equal(permsOf(ID_NEWUSER), '["manage_nodes_read"]');

  actAsUserId(ID_NEWUSER);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 200, "被授予只读权限的账号应能读节点列表");
});

test("E3 demote 不改变 permissions，但 role=user 后一律无权限", async () => {
  actAs("main-admin");
  const res = await userIdRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_NEWUSER}`, {
      method: "POST",
      body: JSON.stringify({ action: "demote" }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: ID_NEWUSER } },
  );
  assert.equal(res.status, 200);
  assert.equal(permsOf(ID_NEWUSER), '["manage_nodes_read"]', "降级不应销毁权限配置");

  actAsUserId(ID_NEWUSER);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 403, "降级后不得拥有任何管理权限");
});

// ===========================================================================
// F. 回归：既有行为未被破坏
// ===========================================================================

test("F1 回归：存量 legacy-unset 管理员仍按全部权限放行（零破坏）", async () => {
  actAsUserId(ID_LEGACY);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 200, "存量账号不得因本次修复而突然失权");
});

test("F2 回归：权限数据损坏的账号按无权限处理（fail-closed）", async () => {
  actAsUserId(ID_BAD);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 403, "权限数据损坏必须保守拒绝");
});

test("F3 回归：普通用户永远没有管理权限", async () => {
  actAsUserId(ID_PLAIN);
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 403);
});

test("F4 回归：主管理员不受任何影响", async () => {
  actAs("main-admin");
  const nodesRes = await nodesRoute.GET();
  assert.equal(nodesRes.status, 200);
  const usersRes = await usersRoute.GET();
  assert.equal(usersRes.status, 200);
});

test("F5 回归：S-1 的修复没有被 S-2 波及（只读管理员不得写 Class B 计量表）", async () => {
  const usageRoute = await import("../app/api/admin/usage/class-b/route.ts");
  actAsUserId(ID_GRANTED); // permissions='["manage_nodes_read"]'
  const res = await usageRoute.POST(
    new Request("http://localhost/api/admin/usage/class-b", {
      method: "POST",
      body: JSON.stringify({ action: "record_official", classB: 1234 }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(res.status, 403, "只读管理员仍不得写入官方计量表");
  const n = (
    sqlite.prepare("SELECT COUNT(*) AS n FROM b2_official_counters").get() as any
  ).n;
  assert.equal(n, 0, "拒绝后不得写入官方计量");
});

// ===========================================================================
// G. 静态护栏：防止 S-2 被回退
// ===========================================================================

test("G1 护栏：写路径必须用 serializePermissionAssignment（空集合 → 哨兵）", () => {
  const p = path.join(here, "..", "app", "api", "admin", "users", "[id]", "permissions", "route.ts");
  const src = fs.readFileSync(p, "utf8");
  assert.ok(
    src.includes("serializePermissionAssignment(next)"),
    "权限写路径必须使用 serializePermissionAssignment",
  );
  assert.ok(
    !src.includes("serializePermissions(next)"),
    "权限写路径不得再使用 serializePermissions（会把空集合写成 '[]'）",
  );
});

test("G2 护栏：promote 必须显式落定权限", () => {
  const p = path.join(here, "..", "app", "api", "admin", "users", "[id]", "route.ts");
  const src = fs.readFileSync(p, "utf8");
  assert.ok(
    src.includes("serializePermissionAssignment(granted)"),
    "promote 必须显式落定权限",
  );
});

test("G3 护栏：hasPermission 不得再出现「空数组 = 全部权限」的判定", () => {
  const p = path.join(here, "..", "lib", "permissions.ts");
  const src = fs.readFileSync(p, "utf8");
  assert.ok(
    !/perms\.length === 0\)\s*return true/.test(src),
    "hasPermission 不得再把空权限集合当成全部权限",
  );
});
