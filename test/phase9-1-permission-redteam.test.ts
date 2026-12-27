/**
 * Phase 9.1 · 权限系统第二轮红队测试（独立攻击 Phase 9 的 A-1 修复）。
 *
 * Phase 9 已修 A-1（JWT 缺失 permissions → 客户端 fail-open）。
 * 本文件**独立攻击**该修复，攻击面包括：
 *   1. JWT 缺失权限字段
 *   2. 非法 JSON
 *   3. 空数组 '[]' 与哨兵 '["__none__"]' 的语义区别
 *   4. 未知权限名
 *   5. 非法角色
 *   6. 旧会话与新会话的一致性（老 token 自愈）
 *   7. API 与 UI 的权限判断是否一致
 *   8. 权限撤销后旧 JWT 是否仍然有效
 *   9. 管理员权限是否存在意外继承
 *
 * 红队原则：**不修改真实账号，不改 legacy-unset 的现有兼容行为**。
 * 目标是证明「A-1 修复没有留下同源残留」，以及找出它遗漏的边角。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";
import {
  PERMISSIONS,
  hasPermission,
  parsePermissionState,
  resolveTokenPermissions,
  serializePermissionAssignment,
  sessionPermissionsPayload,
  NO_PERMISSION,
  type Permission,
} from "../lib/permissions.ts";
import { effectiveRole, isAdminRole, MAIN_ADMIN_EMAIL } from "../lib/roles.ts";

const ALL = PERMISSIONS as readonly Permission[];
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");

// =====================================================================
// 第一部分：纯逻辑红队（无需数据库）
// =====================================================================

test("R-1 JWT 缺失权限字段必须 fail-closed（不得读成 legacy-unset 全权限）", () => {
  for (const missing of [undefined, null]) {
    const payload = sessionPermissionsPayload("ops@example.com", missing);
    assert.equal(
      payload,
      serializePermissionAssignment([]),
      `缺失权限（${String(missing)}）必须落成显式哨兵`,
    );
    const user = { email: "ops@example.com", role: "admin" as const, permissions: payload };
    for (const p of ALL) {
      assert.equal(hasPermission(user, p), false, `${p} 必须被拒绝`);
    }
  }
});

test("R-2 非法 JSON / 未知权限名 / 非数组 一律 fail-closed", () => {
  const bad = ["not-json", "null", "{}", '["not_a_permission"]', ""];
  for (const raw of bad) {
    const state = parsePermissionState(raw);
    assert.equal(state.kind, "invalid", `${JSON.stringify(raw)} 应判为 invalid，实际 ${state.kind}`);
    const user = { email: "ops@example.com", role: "admin" as const, permissions: raw };
    for (const p of ALL) {
      assert.equal(hasPermission(user, p), false, `${JSON.stringify(raw)} 下 ${p} 必须被拒绝`);
    }
  }
  // 注意：'["manage_nodes"]' 是**旧版模块级**写法，会被合法展开成 read+write，
  // 因此它属于 granted 而不是 invalid —— 不得把它当成「未知权限」来断言。
  const legacyModule = parsePermissionState('["manage_nodes"]');
  assert.equal(legacyModule.kind, "granted", "旧版模块级权限应展开为 granted");
});

test("R-3 空数组与哨兵必须语义相反，且空数组的兼容行为保持不变", () => {
  // 哨兵 = 显式无权限
  const none = { email: "ops@example.com", role: "admin" as const, permissions: `["${NO_PERMISSION}"]` };
  assert.equal(hasPermission(none, "manage_nodes_write"), false);

  // 空数组 = legacy-unset = 全部权限（**有意保留**的兼容行为，本轮不得改动）
  const legacy = { email: "ops@example.com", role: "admin" as const, permissions: "[]" };
  assert.equal(
    hasPermission(legacy, "manage_nodes_write"),
    true,
    "legacy-unset 的兼容行为必须保持（不得借红队之名收紧）",
  );

  // 哨兵优先：混进了别的权限也必须判显式无权限
  const mixed = {
    email: "ops@example.com",
    role: "admin" as const,
    permissions: `["${NO_PERMISSION}","manage_nodes_write"]`,
  };
  assert.equal(hasPermission(mixed, "manage_nodes_write"), false, "哨兵必须优先于具体权限");
});

test("R-4 非法角色不得提权", () => {
  const badRoles = ["Admin", "ADMIN", "root", "superuser", "", " admin", "admin ", "null"];
  for (const role of badRoles) {
    const user = {
      email: "ops@example.com",
      role,
      permissions: '["manage_nodes_write"]',
    };
    for (const p of ALL) {
      assert.equal(
        hasPermission(user as any, p),
        false,
        `非法角色 ${JSON.stringify(role)} 下 ${p} 必须被拒绝（不得提权）`,
      );
    }
  }
  // 白名单邮箱是**有意**的设计：主管理员不可被降级
  const whitelisted = { email: MAIN_ADMIN_EMAIL, role: "user", permissions: "[]" };
  assert.equal(hasPermission(whitelisted, "manage_nodes_write"), true, "主管理员白名单是设计意图");
});

test("R-5 管理员权限不得意外继承给普通用户", () => {
  // 普通用户即使 permissions 里塞满全部权限，也一律无权
  const plain = {
    email: "plain@example.com",
    role: "user",
    permissions: JSON.stringify([...ALL]),
  };
  for (const p of ALL) {
    assert.equal(hasPermission(plain, p), false, `普通用户不得因权限数据获得 ${p}`);
  }
  // 角色归一化前后判定一致（UI 用归一化 role，API 用原始 role）
  for (const raw of ["admin", "Admin", "user", ""]) {
    const normalized = effectiveRole(raw, "ops@example.com");
    const ui = hasPermission(
      { email: "ops@example.com", role: normalized, permissions: '["manage_nodes_read"]' },
      "manage_nodes_read",
    );
    const api = hasPermission(
      { email: "ops@example.com", role: raw, permissions: '["manage_nodes_read"]' },
      "manage_nodes_read",
    );
    assert.equal(ui, api, `role=${JSON.stringify(raw)} 时 UI 与 API 判定必须一致`);
  }
});

test("R-6 旧会话自愈：token 里缺失/空的权限字段必须从数据库回填", () => {
  // token 完全没有 permissions 字段（升级前签发的老会话）
  assert.equal(
    resolveTokenPermissions(undefined, "ops@example.com", '["manage_nodes_read"]'),
    '["manage_nodes_read"]',
    "老会话缺 permissions 时必须回填数据库值",
  );
  // token 里是空串（无效值）→ 同样必须回填，而不是保留成无效值
  assert.equal(
    resolveTokenPermissions("", "ops@example.com", '["manage_nodes_read"]'),
    '["manage_nodes_read"]',
    "老会话 permissions 为空串时必须回填数据库值",
  );
  // token 里已有有效值 → 原样保留（不得被数据库覆盖）
  assert.equal(
    resolveTokenPermissions('["manage_users_write"]', "ops@example.com", '["manage_nodes_read"]'),
    '["manage_users_write"]',
    "已有有效快照必须原样保留",
  );
  // legacy-unset 的 '[]' 也是有效值 → 原样保留（兼容行为不变）
  assert.equal(
    resolveTokenPermissions("[]", "ops@example.com", '["manage_nodes_read"]'),
    "[]",
    "'[]' 是有效的 legacy-unset 快照，必须原样保留",
  );
  // 数据库也缺失 → 落显式哨兵（fail-closed）
  assert.equal(
    resolveTokenPermissions(undefined, "ops@example.com", null),
    serializePermissionAssignment([]),
    "数据库也缺失时必须落显式哨兵（fail-closed）",
  );
  // 主管理员 → 全部权限（与登录时一致）
  const main = resolveTokenPermissions(undefined, MAIN_ADMIN_EMAIL, null);
  assert.equal(main, JSON.stringify([...ALL]), "主管理员回填必须得到全部权限");
});

test("R-7 护栏：lib/auth.ts 的会话回填必须走 resolveTokenPermissions（不得回退成 ?? 语义）", () => {
  const src = fs.readFileSync(path.join(repoRoot, "lib", "auth.ts"), "utf8");
  assert.ok(
    src.includes("resolveTokenPermissions"),
    "lib/auth.ts 必须调用 resolveTokenPermissions 处理会话权限回填",
  );
  // 回填分支不得再写成 `token.permissions ?? sessionPermissionsPayload(...)`：
  // `??` 不会替换空串，空串会被原样保留 → 客户端判 invalid（无权），
  // 而服务端按数据库判定（有权）→ 出现「界面无权、后端放行」的反向事故。
  assert.ok(
    !/token\.permissions\s*\?\?\s*sessionPermissionsPayload/.test(src),
    "lib/auth.ts 的回填分支不得用 ?? 兜底 token.permissions（空串语义错误）",
  );
  // 登录分支与 session 分支的兜底必须是显式哨兵（fail-closed），不得是 "[]"
  assert.ok(
    !/token\.permissions\s*\?\?\s*serializePermissions/.test(src),
    "lib/auth.ts 不得用 serializePermissions 兜底 token.permissions（\"[]\" 会被读成 legacy-unset 全权限）",
  );
});

// =====================================================================
// 第二部分：端到端红队（真实 DB + 真实管理 API）
// =====================================================================

const state: { env: any; session: any } = { env: null, session: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

mock.module("@/lib/auth", {
  namedExports: {
    createAuth: () => ({ auth: async () => state.session }),
  },
});

const adminUsersRoute = await import("../app/api/admin/users/route.ts");
const adminUserRoute = await import("../app/api/admin/users/[id]/route.ts");
const adminPermRoute = await import("../app/api/admin/users/[id]/permissions/route.ts");

let sqlite: DatabaseSync;

const ID_VICTIM = "rt-victim"; // 被撤销权限的管理员
const ID_MAIN = "rt-main"; // 主管理员

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(repoRoot, "drizzle", "migrations"));

  const ins = sqlite.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  );
  ins.run(ID_VICTIM, "受害者", "victim@example.com", "h", "admin", 1073741824, '["manage_users_read"]', "sk_v");
  ins.run(ID_MAIN, "主管理员", MAIN_ADMIN_EMAIL, "h", "admin", 1073741824, "[]", "sk_m");

  state.env = { DB: makeD1Shim(sqlite), AUTH_SECRET: "test-secret" };
});

after(() => {
  sqlite?.close();
});

function setSession(id: string, email: string, role: string, permissions: string) {
  state.session = { user: { id, email, name: "u", role, permissions } };
}

/**
 * 端到端红队 R-8：权限撤销后，**旧 JWT 快照**是否还能通过 API。
 *
 * 期望：API 每次查库 → 撤销**立即生效** → 旧 JWT 也被拒绝（403）。
 */
test("R-8 权限撤销后旧 JWT 立即失效（API 每次查库）", async () => {
  // 撤销前：旧 JWT 快照里有 manage_users_read → 放行
  setSession(ID_VICTIM, "victim@example.com", "admin", '["manage_users_read"]');
  const before = await adminUsersRoute.GET();
  assert.equal(before.status, 200, `撤销前应放行，实际 ${before.status}`);

  // 主管理员撤销该账号的权限（走真实的权限编辑接口）
  setSession(ID_MAIN, MAIN_ADMIN_EMAIL, "admin", "[]");
  const revoked = await adminPermRoute.POST(
    new Request(`http://localhost/api/admin/users/${ID_VICTIM}/permissions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ permissions: [] }),
    }),
    { params: { id: ID_VICTIM } },
  );
  assert.ok(
    revoked.status === 200 || revoked.status === 201,
    `撤销权限应成功，实际 ${revoked.status} ${await revoked.clone().text()}`,
  );

  const after = sqlite
    .prepare("SELECT permissions FROM users WHERE id = ?")
    .get(ID_VICTIM) as any;
  assert.equal(
    after.permissions,
    serializePermissionAssignment([]),
    "撤销后数据库必须是显式哨兵",
  );

  // **同一个旧 JWT 快照**再来 → 必须被拒绝
  setSession(ID_VICTIM, "victim@example.com", "admin", '["manage_users_read"]');
  const afterRevoke = await adminUsersRoute.GET();
  assert.equal(
    afterRevoke.status,
    403,
    `权限撤销后旧 JWT 必须立即失效，实际 ${afterRevoke.status}`,
  );
});

/**
 * 端到端红队 R-9：API 与 UI 对同一账号的判定方向必须安全。
 *
 * API 以数据库为准（严格），UI 以 JWT 快照为准（滞后）。
 * 允许 UI 滞后，但**不允许**「UI 显示无权、API 却放行」这种反向事故。
 */
test("R-9 UI 与 API 的判定不得反向（UI 更严可以，API 更松不行）", async () => {
  const row = sqlite
    .prepare("SELECT role, email, permissions FROM users WHERE id = ?")
    .get(ID_VICTIM) as any;

  // UI 路径：JWT 快照（撤销前的老快照，滞后）
  const uiAllows = hasPermission(
    { email: row.email, role: "admin", permissions: '["manage_users_read"]' },
    "manage_users_read",
  );
  // API 路径：数据库当前值
  const apiAllows = hasPermission(
    { email: row.email, role: row.role, permissions: row.permissions },
    "manage_users_read",
  );

  assert.equal(apiAllows, false, "API 依据数据库必须拒绝");
  assert.ok(
    uiAllows === false || uiAllows === true,
    "UI 判定必须是确定值",
  );
  if (uiAllows) {
    // UI 显示有权限（滞后）→ 点下去会 403。方向是安全的，但必须被记录。
    assert.equal(
      apiAllows,
      false,
      "UI 显示有权限时，API 必须拒绝（滞后可以，反向不行）",
    );
  }
});

/**
 * 端到端红队 R-10：把账号从 admin 降为 user 后，旧 JWT 里的 admin 角色不得让 API 放行。
 */
test("R-10 降级后旧 JWT 里的 admin 角色不得让 API 放行", async () => {
  const id = "rt-demote";
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, '["manage_users_read"]', ?)`,
    )
    .run(id, "降级", "demote@example.com", "h", 1073741824, "sk_d");

  // 旧 JWT 快照里 role=admin
  setSession(id, "demote@example.com", "admin", '["manage_users_read"]');
  assert.equal((await adminUsersRoute.GET()).status, 200, "降级前应放行");

  // 主管理员降级（真实 API）
  setSession(ID_MAIN, MAIN_ADMIN_EMAIL, "admin", "[]");
  const res = await adminUserRoute.POST(
    new Request(`http://localhost/api/admin/users/${id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "demote" }),
    }),
    { params: { id } },
  );
  assert.ok(res.status === 200 || res.status === 201, `降级应成功，实际 ${res.status}`);

  // 旧 JWT 快照仍声称 role=admin，但 API 必须以数据库为准 → 拒绝
  setSession(id, "demote@example.com", "admin", '["manage_users_read"]');
  const after = await adminUsersRoute.GET();
  assert.equal(after.status, 403, `降级后旧 JWT 必须被拒绝，实际 ${after.status}`);
});
