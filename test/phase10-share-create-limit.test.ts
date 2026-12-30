/**
 * Phase 10 · 方向 B：用户级「每日创建分享」上限。
 *
 * 覆盖：
 *   C-1 存量默认（share_create_limit = NULL）→ 不限，且**零写入**（行为零变化）
 *   C-2 达到上限被拒 429 `share_create_limit_exceeded`，被拒不扣名额
 *   C-3 删除分享不归还名额（证明「按 shares 滚动窗口 COUNT」的旧方案会被绕过）
 *   C-4 复用已有分享不消耗名额
 *   C-5 并发创建：限额 1 时恰好一个成功
 *   C-6 同文件并发：另一个请求复用并**归还**刚占的名额
 *   C-7 主管理员豁免（且不写任何计数）
 *   C-8 limit = 0 → 禁止创建分享
 *   C-9 管理员 API：set_share_limit 写库 + 审计 + 列表字段 + 主管理员保护 + 非法值
 *   C-10 迁移静态检查（0017 含新列与新表）
 *   C-11 静态护栏：归还必须传预扣时的日键（不得用落库时刻的 utcDayKey）
 *
 * 全程真实 route handler + 真实 node:sqlite + 真实 drizzle + 真实迁移 SQL，
 * 不访问真实 B2、不写生产库。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";

// 每个用例独立账号，避免相互污染
const U_LIMIT2 = "u-limit2";
const U_REUSE = "u-reuse";
const U_DEL = "u-del";
const U_CONC = "u-conc";
const U_SAME = "u-same";
const U_SAME1 = "u-same1";
const U_FREE = "u-free";
const U_ZERO = "u-zero";
const U_MAIN = "u-main";
const U_ADMIN = "u-adminw";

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

// 真实路由处理器（必须在替身注册之后再 import）
const sharesRoute = await import("../app/api/shares/route.ts");
const adminUserRoute = await import("../app/api/admin/users/[id]/route.ts");
const adminUsersRoute = await import("../app/api/admin/users/route.ts");
const { utcDayKey } = await import("../lib/download-quota.ts");
const { SHARE_CREATE_LIMIT_ERROR } = await import("../lib/share-limits.ts");

let sqlite: DatabaseSync;
const here = path.dirname(fileURLToPath(import.meta.url));

function setSession(id: string, email: string, role = "user") {
  state.session = { user: { id, email, name: "测试用户", role } };
}

function seedFile(id: string, userId: string) {
  sqlite
    .prepare(
      `INSERT INTO files (id, name, user_id, size, is_folder, is_deleted, created_at, updated_at)
       VALUES (?, ?, ?, 10, 0, 0, 0, 0)`,
    )
    .run(id, `${id}.txt`, userId);
}

function seedUser(id: string, email: string, opts?: {
  role?: string;
  permissions?: string;
  shareCreateLimit?: number | null;
}) {
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, share_create_limit, permissions, api_token)
       VALUES (?, ?, ?, 'not-used', ?, 0, 1073741824, ?, ?, ?)`,
    )
    .run(
      id,
      `用户-${id}`,
      email,
      opts?.role ?? "user",
      opts?.shareCreateLimit === undefined ? null : opts.shareCreateLimit,
      opts?.permissions ?? "[]",
      `sk_${id}`,
    );
}

function postShare(fileId: string) {
  return sharesRoute.POST(
    new Request("http://localhost/api/shares", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fileId }),
    }),
  );
}

/** 当日已创建次数（直接读计数表，绕过生产代码） */
function createCount(userId: string): number {
  const row = sqlite
    .prepare("SELECT count FROM share_create_usage WHERE user_id = ? AND day = ?")
    .get(userId, utcDayKey()) as any;
  return row ? Number(row.count) : 0;
}

function shareRows(userId: string): number {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS n FROM shares WHERE user_id = ?")
    .get(userId) as any;
  return Number(row?.n ?? 0);
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  seedUser(U_LIMIT2, "limit2@example.com", { shareCreateLimit: 2 });
  seedUser(U_REUSE, "reuse@example.com", { shareCreateLimit: 2 });
  seedUser(U_DEL, "del@example.com", { shareCreateLimit: 1 });
  seedUser(U_CONC, "conc@example.com", { shareCreateLimit: 1 });
  seedUser(U_SAME, "same@example.com", { shareCreateLimit: 2 });
  seedUser(U_SAME1, "same1@example.com", { shareCreateLimit: 1 });
  seedUser(U_FREE, "free@example.com", { shareCreateLimit: null });
  seedUser(U_ZERO, "zero@example.com", { shareCreateLimit: 0 });
  seedUser(U_MAIN, MAIN_ADMIN_EMAIL, { shareCreateLimit: 1 });
  seedUser(U_ADMIN, "ops-writer-p10@example.com", {
    role: "admin",
    permissions: '["manage_users_write"]',
  });

  for (const id of ["l2-a", "l2-b", "l2-c"]) seedFile(id, U_LIMIT2);
  for (const id of ["ru-a", "ru-b", "ru-c"]) seedFile(id, U_REUSE);
  for (const id of ["del-a", "del-b"]) seedFile(id, U_DEL);
  for (const id of ["cc-a", "cc-b"]) seedFile(id, U_CONC);
  seedFile("same-a", U_SAME);
  seedFile("s1-a", U_SAME1);
  for (const id of ["fr-a", "fr-b", "fr-c"]) seedFile(id, U_FREE);
  seedFile("zero-a", U_ZERO);
  for (const id of ["mn-a", "mn-b", "mn-c"]) seedFile(id, U_MAIN);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
  };
});

after(() => {
  sqlite?.close();
});

// =====================================================================
// C-1 存量默认不限 + 零写入
// =====================================================================

test("C-1 share_create_limit 为 NULL 时：创建分享不受限，且不写任何计数行（行为零变化）", async () => {
  setSession(U_FREE, "free@example.com");
  for (const f of ["fr-a", "fr-b", "fr-c"]) {
    const res = await postShare(f);
    assert.equal(res.status, 201, `存量不限账号必须能继续创建分享，实际 ${res.status}`);
  }
  const rows = sqlite
    .prepare("SELECT COUNT(*) AS n FROM share_create_usage WHERE user_id = ?")
    .get(U_FREE) as any;
  assert.equal(
    Number(rows.n),
    0,
    "不限额账号不得产生任何计数写入（存量行为零变化）",
  );
});

// =====================================================================
// C-2 达到上限被拒 + 被拒不扣名额
// =====================================================================

test("C-2 达到上限返回 429 share_create_limit_exceeded，且被拒请求不扣名额", async () => {
  setSession(U_LIMIT2, "limit2@example.com");

  const r1 = await postShare("l2-a");
  const r2 = await postShare("l2-b");
  assert.equal(r1.status, 201);
  assert.equal(r2.status, 201);
  assert.equal(createCount(U_LIMIT2), 2, "两次创建应计 2 次");

  const r3 = await postShare("l2-c");
  assert.equal(r3.status, 429, `第 3 次创建必须被拒（429），实际 ${r3.status}`);
  const body = (await r3.json()) as { error?: string; limit?: number; used?: number };
  assert.equal(body.error, "share_create_limit_exceeded");
  assert.equal(body.limit, 2);
  assert.equal(body.used, 2);
  assert.equal(createCount(U_LIMIT2), 2, "被拒请求不得扣名额");
  assert.equal(shareRows(U_LIMIT2), 2, "被拒请求不得落库分享");
});

// =====================================================================
// C-3 删除分享不归还名额（旧方案缺陷的红态证明）
// =====================================================================

test("C-3 删除分享不归还名额：按 shares COUNT 的旧方案会被「创建→删除→创建」绕过", async () => {
  setSession(U_DEL, "del@example.com");

  const r1 = await postShare("del-a");
  assert.equal(r1.status, 201);
  assert.equal(createCount(U_DEL), 1);

  // DELETE /api/shares/[id] 是硬删除（db.delete(shares)）——行真的没了
  sqlite.prepare("DELETE FROM shares WHERE user_id = ?").run(U_DEL);
  assert.equal(shareRows(U_DEL), 0, "删除后 shares 表里确实没有记录了");

  // 若上限按「shares 表的 COUNT」判定，此刻会认为「已用 0 个」→ 会放行；
  // 独立计数表保证名额不回收 → 必须仍然被拒。
  const r2 = await postShare("del-b");
  assert.equal(
    r2.status,
    429,
    `删除分享不应归还当日名额（按 shares COUNT 的旧方案会放行），实际 ${r2.status}`,
  );
  assert.equal(createCount(U_DEL), 1, "删除操作不得改动当日计数");
});

// =====================================================================
// C-4 复用已有分享不消耗名额
// =====================================================================

test("C-4 复用已有分享（同文件再次 POST）不消耗名额", async () => {
  setSession(U_REUSE, "reuse@example.com");

  const r1 = await postShare("ru-a");
  assert.equal(r1.status, 201);
  const r2 = await postShare("ru-a"); // 复用同一条分享
  assert.equal(r2.status, 200, `复用已有分享应返回 200，实际 ${r2.status}`);
  assert.equal(createCount(U_REUSE), 1, "复用不得计一次新建");
  assert.equal(shareRows(U_REUSE), 1);

  const r3 = await postShare("ru-b");
  assert.equal(r3.status, 201);
  assert.equal(createCount(U_REUSE), 2);

  const r4 = await postShare("ru-c");
  assert.equal(r4.status, 429, `名额用完后第 3 个文件必须被拒，实际 ${r4.status}`);
});

// =====================================================================
// C-5 并发创建：限额 1 时恰好一个成功
// =====================================================================

test("C-5 并发创建（限额 1）：恰好一个成功，另一个 429", async () => {
  setSession(U_CONC, "conc@example.com");

  const results = await Promise.all([postShare("cc-a"), postShare("cc-b")]);
  const statuses = results.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(
    statuses,
    [201, 429],
    `并发 2 个请求、限额 1 → 必须恰好一个 201、一个 429，实际 ${JSON.stringify(statuses)}`,
  );
  assert.equal(createCount(U_CONC), 1, "并发下计数必须为 1");
  assert.equal(shareRows(U_CONC), 1, "并发下只能落一条分享");
});

// =====================================================================
// C-6 同文件并发：复用并归还名额
// =====================================================================

test("C-6 同文件并发（限额 2）：一个新建、一个复用并归还刚占的名额", async () => {
  setSession(U_SAME, "same@example.com");

  const results = await Promise.all([postShare("same-a"), postShare("same-a")]);
  const statuses = results.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(
    statuses,
    [200, 201],
    `同一文件并发必须恰好一条新建 + 一条复用，实际 ${JSON.stringify(statuses)}`,
  );
  assert.equal(shareRows(U_SAME), 1, "同一文件只能有一条分享");
  assert.equal(
    createCount(U_SAME),
    1,
    "复用那一次必须归还预扣的名额（最终计数只能是 1，不是 2）",
  );
});

// =====================================================================
// C-12 同文件并发 + 限额 1：必须复用（200）而不是 429
// =====================================================================

test("C-12 同文件并发 + 限额 1：并发请求须复用已有分享（200），不得误拒为 429", async () => {
  setSession(U_SAME1, "same1@example.com");

  const results = await Promise.all([postShare("s1-a"), postShare("s1-a")]);
  const statuses = results.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(
    statuses,
    [200, 201],
    `限额 1 + 同一文件并发：一个新建、一个复用，不得把复用误拒成 429（限额只拦新建），实际 ${JSON.stringify(statuses)}`,
  );
  assert.equal(shareRows(U_SAME1), 1, "同一文件只能有一条分享");
  assert.equal(createCount(U_SAME1), 1, "只应消耗 1 个名额");
});

// =====================================================================
// C-7 主管理员豁免
// =====================================================================

test("C-7 主管理员豁免：即使设置了上限也可自由创建，且不写计数", async () => {
  setSession(U_MAIN, MAIN_ADMIN_EMAIL, "admin");

  for (const f of ["mn-a", "mn-b", "mn-c"]) {
    const res = await postShare(f);
    assert.equal(res.status, 201, `主管理员应豁免分享创建上限，实际 ${res.status}`);
  }
  const rows = sqlite
    .prepare("SELECT COUNT(*) AS n FROM share_create_usage WHERE user_id = ?")
    .get(U_MAIN) as any;
  assert.equal(Number(rows.n), 0, "主管理员豁免路径不得写任何计数");
});

// =====================================================================
// C-8 limit = 0 → 禁止创建
// =====================================================================

test("C-8 share_create_limit = 0 时禁止创建分享（429），且不写计数", async () => {
  setSession(U_ZERO, "zero@example.com");
  const res = await postShare("zero-a");
  assert.equal(res.status, 429, `limit=0 必须禁止创建，实际 ${res.status}`);
  const body = (await res.json()) as { error?: string };
  assert.equal(body.error, "share_create_limit_exceeded");
  assert.equal(createCount(U_ZERO), 0);
  assert.equal(shareRows(U_ZERO), 0);
});

// =====================================================================
// C-9 管理员 API
// =====================================================================

test("C-9 管理员 API：set_share_limit 写库 + 审计 + 列表字段 + 校验 + 主管理员保护", async () => {
  setSession(U_ADMIN, "ops-writer-p10@example.com", "admin");

  // 设置上限
  const res = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit: 7 }),
    }),
    { params: { id: U_LIMIT2 } },
  );
  assert.equal(res.status, 200, `set_share_limit 应成功，实际 ${res.status}`);
  const row = sqlite
    .prepare("SELECT share_create_limit FROM users WHERE id = ?")
    .get(U_LIMIT2) as any;
  assert.equal(Number(row.share_create_limit), 7, "上限必须落库");

  // 审计留痕
  const audit = sqlite
    .prepare(
      "SELECT action, details FROM audit_logs WHERE action = ? AND target_id = ? ORDER BY rowid DESC",
    )
    .all("user.share_limit.update", U_LIMIT2) as any[];
  assert.ok(audit.length >= 1, "必须写入 user.share_limit.update 审计日志");
  assert.ok(
    String(audit[0].details ?? "").includes("7"),
    `审计 details 应包含新上限，实际 ${audit[0].details}`,
  );

  // 列表字段
  const listRes = await adminUsersRoute.GET();
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    users: Array<{ id: string; shareCreateLimit: number | null; shareCreatedToday: number }>;
  };
  const target = listBody.users.find((u) => u.id === U_LIMIT2);
  assert.ok(target, "用户列表应包含目标用户");
  assert.equal(target!.shareCreateLimit, 7, "列表必须回显 shareCreateLimit");
  assert.equal(
    typeof target!.shareCreatedToday,
    "number",
    "列表必须包含 shareCreatedToday",
  );

  // 非法值
  const bad = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit: -1 }),
    }),
    { params: { id: U_LIMIT2 } },
  );
  assert.equal(bad.status, 400, `负数上限必须 400，实际 ${bad.status}`);
  const badBody = (await bad.json()) as { error?: string };
  assert.equal(badBody.error, "invalid_share_limit");

  // 清空为不限
  const clear = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit: null }),
    }),
    { params: { id: U_LIMIT2 } },
  );
  assert.equal(clear.status, 200);
  const row2 = sqlite
    .prepare("SELECT share_create_limit FROM users WHERE id = ?")
    .get(U_LIMIT2) as any;
  assert.equal(row2.share_create_limit, null, "清空后应为 NULL（不限）");

  // 主管理员保护
  const protectedRes = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit: 1 }),
    }),
    { params: { id: U_MAIN } },
  );
  assert.equal(
    protectedRes.status,
    403,
    `主管理员目标必须被保护（403），实际 ${protectedRes.status}`,
  );
  const protectedBody = (await protectedRes.json()) as { error?: string };
  assert.equal(protectedBody.error, "main_admin_protected");

  // 普通用户无权调用
  setSession(U_LIMIT2, "limit2@example.com", "user");
  const forbidden = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit: 1 }),
    }),
    { params: { id: U_LIMIT2 } },
  );
  assert.equal(forbidden.status, 403, `普通用户必须 403，实际 ${forbidden.status}`);

  // 还原 U_LIMIT2 的上限为 2（供后续潜在用例/检查保持初值）
  sqlite.prepare("UPDATE users SET share_create_limit = 2 WHERE id = ?").run(U_LIMIT2);
});

// =====================================================================
// C-10 迁移静态检查
// =====================================================================

test("C-10 迁移 0017 必须包含 share_create_limit 新列与 share_create_usage 新表", () => {
  const migDir = path.join(here, "..", "drizzle", "migrations");
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const all = files
    .map((f) => fs.readFileSync(path.join(migDir, f), "utf8"))
    .join("\n");
  assert.ok(
    all.includes("share_create_limit"),
    "迁移必须包含 users.share_create_limit 列",
  );
  assert.ok(
    all.includes("CREATE TABLE `share_create_usage`"),
    "迁移必须创建 share_create_usage 表（独立计数表）",
  );
});

// =====================================================================
// C-11 静态护栏：归还必须传预扣时的日键
// =====================================================================

test("C-11 静态护栏：releaseShareCreate 的所有调用必须传预扣返回的日键（不是落库时刻的日键）", () => {
  const src = fs.readFileSync(
    path.join(here, "..", "app", "api", "shares", "route.ts"),
    "utf8",
  );
  const calls = [
    ...src.matchAll(/releaseShareCreate\(\s*db\s*,\s*userId\s*,\s*([A-Za-z0-9_.]+)\s*\)/g),
  ].map((m) => m[1]);
  assert.ok(
    calls.length >= 2,
    `route 中应至少有 2 处归还调用（插入异常 + 复用归还），实际 ${calls.length}`,
  );
  for (const arg of calls) {
    assert.equal(
      arg,
      "reservedDay",
      `归还必须传预扣返回的日键（reservedDay），不得传其它值（D-2 教训：跨零点日键错配），实际 ${arg}`,
    );
  }
  assert.ok(
    /reservedDay\s*=\s*slot\.day/.test(src),
    "reservedDay 必须来自 reserveShareCreate 返回的 day",
  );
});

// =====================================================================
// C-13 前后端错误码一致性
// =====================================================================

test("C-13 前端 ShareDialog 必须识别 share_create_limit_exceeded（不得只显示泛化失败）", () => {
  const src = fs.readFileSync(
    path.join(here, "..", "components", "ShareDialog.tsx"),
    "utf8",
  );
  assert.ok(
    src.includes(SHARE_CREATE_LIMIT_ERROR),
    `前端 ShareDialog 必须按后端错误码 ${SHARE_CREATE_LIMIT_ERROR} 给出可读提示，否则用户只会看到「创建分享失败」`,
  );
});
