/**
 * 第四阶段复审 · S-1 / S-6：管理 API 鉴权矩阵回归测试。
 *
 * 背景：
 * - **S-1（代码缺陷）**：`POST /api/admin/usage/class-b` 曾用只读权限
 *   `manage_nodes_read` 写入官方计量表 → 只读管理员可篡改唯一与账单对齐的数据源。
 *   本轮已把 POST 改为 `manage_nodes_write`。
 * - **S-6（测试缺口）**：旧鉴权替身恒为「主管理员 + 空权限数组」，
 *   `isMainAdmin()` 短路 + `permissions='[]'` 的 fail-open 双重叠加，
 *   导致 **401 / 403 拒绝分支从未被执行过**。
 *   本文件用 `test/helpers/auth-session.ts` 的可切换角色替身补齐真实拒绝路径。
 *
 * 测试栈：真实迁移 SQL + 真实 node:sqlite + 真实路由 + 真实鉴权实现
 * （lib/authz.ts 的 requirePermission 未被 mock，只替换了会话来源 @/lib/auth）。
 * 全程不接触生产 D1，不消耗真实 B2 额度。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";
import {
  actAs,
  signOut,
  insertAuthFixtures,
  installAuthSessionStub,
} from "./helpers/auth-session.ts";

const state: { env: any } = { env: null };

// 鉴权替身必须先于被测路由安装（它替换 @/lib/auth 的会话来源，
// lib/authz.ts 的 requirePermission 本身**没有被 mock**，走的是真实鉴权逻辑）。
installAuthSessionStub();

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

const usageRoute = await import("../app/api/admin/usage/class-b/route.ts");
const nodesRoute = await import("../app/api/admin/nodes/route.ts");
const nodesIdRoute = await import("../app/api/admin/nodes/[id]/route.ts");
const usersRoute = await import("../app/api/admin/users/route.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, "..", "drizzle", "migrations");
const routeSourcePath = path.join(
  here,
  "..",
  "app",
  "api",
  "admin",
  "usage",
  "class-b",
  "route.ts",
);

let sqlite: DatabaseSync;

function count(table: string): number {
  return (sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n;
}

function officialRows(): any[] {
  return sqlite.prepare("SELECT day, class_b, source FROM b2_official_counters").all() as any[];
}

function post(body: unknown): Request {
  return new Request("http://localhost/api/admin/usage/class-b", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, migrationsDir);
  insertAuthFixtures(sqlite);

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

// ---------------------------------------------------------------------------
// 一、GET（读取）权限矩阵 —— 必须仍然是「只读即可」
// ---------------------------------------------------------------------------

test("GET 用例 1：只读管理员可读取用量快照（证明 GET 仍用 manage_nodes_read）", async () => {
  actAs("admin-read");
  const res = await usageRoute.GET();
  assert.equal(res.status, 200, "只读管理员必须能读快照");
  const snap = (await res.json()) as any;
  assert.ok(snap.sourceNote, "快照必须带来源声明");
  const text = JSON.stringify(snap);
  assert.ok(!text.includes("secretKey"), "不得回传密钥");
  assert.ok(!text.includes("accessKey"), "不得回传访问密钥");
});

test("GET 用例 2：读写管理员可读取用量快照", async () => {
  actAs("admin-write");
  const res = await usageRoute.GET();
  assert.equal(res.status, 200);
});

test("GET 用例 3：主管理员可读取用量快照", async () => {
  actAs("main-admin");
  const res = await usageRoute.GET();
  assert.equal(res.status, 200);
});

test("GET 用例 4：未登录 → 401 unauthorized", async () => {
  signOut();
  const res = await usageRoute.GET();
  assert.equal(res.status, 401, "未登录必须 401");
  const body = (await res.json()) as any;
  assert.equal(body.error, "unauthorized");
});

test("GET 用例 5：无管理员权限的普通用户 → 403 forbidden", async () => {
  actAs("plain-user");
  const res = await usageRoute.GET();
  assert.equal(res.status, 403, "普通用户必须 403");
  const body = (await res.json()) as any;
  assert.equal(body.error, "forbidden");
});

test("GET 用例 6：被封禁的管理员 → 403 forbidden", async () => {
  actAs("admin-banned");
  const res = await usageRoute.GET();
  assert.equal(res.status, 403, "封禁账号必须 403");
  const body = (await res.json()) as any;
  assert.equal(body.error, "forbidden");
});

// ---------------------------------------------------------------------------
// 二、POST（写入）权限矩阵 —— S-1 的核心
// ---------------------------------------------------------------------------

test("POST 用例 1（S-1 核心）：具备写权限的管理员 → 允许且确实写库", async () => {
  actAs("admin-write");
  const res = await usageRoute.POST(
    post({ action: "record_official", classB: 2400, source: "b2-console" }),
  );
  assert.equal(res.status, 200, "读写管理员必须能录入官方读数");
  const body = (await res.json()) as any;
  assert.equal(body.recorded.classB, 2400);
  assert.equal(count("b2_official_counters"), 1, "官方计量必须落库");
  assert.equal(officialRows()[0].class_b, 2400);
});

test("POST 用例 2（S-1 核心）：只有读取权限的管理员 → 403 且未写入任何表", async () => {
  const before = {
    official: count("b2_official_counters"),
    alertState: count("b2_alert_state"),
    alertEvents: count("b2_alert_events"),
  };

  actAs("admin-read");
  const res = await usageRoute.POST(
    post({ action: "record_official", classB: 9999, source: "b2-console" }),
  );

  assert.equal(res.status, 403, "只读管理员写入官方计量必须被拒绝");
  const body = (await res.json()) as any;
  assert.equal(body.error, "forbidden");

  assert.equal(count("b2_official_counters"), before.official, "拒绝后不得写入官方计量");
  assert.equal(count("b2_alert_state"), before.alertState, "拒绝后不得写入告警状态");
  assert.equal(count("b2_alert_events"), before.alertEvents, "拒绝后不得写入告警事件");
});

test("POST 用例 3（S-1 核心）：只读管理员连 evaluate 也不能触发落库", async () => {
  const beforeEvents = count("b2_alert_events");
  const beforeState = count("b2_alert_state");

  actAs("admin-read");
  const res = await usageRoute.POST(post({ action: "evaluate" }));

  assert.equal(res.status, 403);
  assert.equal(count("b2_alert_events"), beforeEvents, "拒绝后不得产生告警事件");
  assert.equal(count("b2_alert_state"), beforeState, "拒绝后不得产生告警状态");
});

test("POST 用例 4：无管理员权限的普通用户 → 403 且未写入", async () => {
  const before = count("b2_official_counters");

  actAs("plain-user");
  const res = await usageRoute.POST(
    post({ action: "record_official", classB: 8888, source: "b2-console" }),
  );

  assert.equal(res.status, 403, "普通用户写入必须被拒绝");
  assert.equal(count("b2_official_counters"), before, "拒绝后不得写入官方计量");
});

test("POST 用例 5：未登录 → 401 且未写入", async () => {
  const before = count("b2_official_counters");

  signOut();
  const res = await usageRoute.POST(
    post({ action: "record_official", classB: 7777, source: "b2-console" }),
  );

  assert.equal(res.status, 401, "未登录写入必须 401");
  const body = (await res.json()) as any;
  assert.equal(body.error, "unauthorized");
  assert.equal(count("b2_official_counters"), before, "拒绝后不得写入官方计量");
});

test("POST 用例 6：被封禁的管理员 → 403 且未写入", async () => {
  const before = count("b2_official_counters");

  actAs("admin-banned");
  const res = await usageRoute.POST(
    post({ action: "record_official", classB: 6666, source: "b2-console" }),
  );

  assert.equal(res.status, 403, "封禁账号写入必须 403");
  assert.equal(count("b2_official_counters"), before, "拒绝后不得写入官方计量");
});

test("POST 用例 7：主管理员旁路仍然有效（不得因修复而误伤）", async () => {
  actAs("main-admin");
  const res = await usageRoute.POST(post({ action: "evaluate" }));
  assert.equal(res.status, 200, "主管理员必须仍然可用");
});

// ---------------------------------------------------------------------------
// 三、既有管理功能未回归
// ---------------------------------------------------------------------------

test("回归 1：只读管理员仍可读取节点列表（manage_nodes_read 未被误改）", async () => {
  actAs("admin-read");
  const res = await nodesRoute.GET();
  assert.equal(res.status, 200, "只读管理员读节点列表必须仍然可用");
});

test("回归 2：只读管理员不得新增节点（manage_nodes_write 仍然生效）", async () => {
  actAs("admin-read");
  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      body: JSON.stringify({
        name: "越权节点",
        endpoint: "https://s3.example.test",
        region: "us-west-004",
        accessKey: "ak-x",
        secretKey: "sk-x",
        bucketName: "bucket-x",
      }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(res.status, 403, "只读管理员新增节点必须 403");
});

test("回归 3：只读管理员不得修改节点（设为默认等写操作被拒）", async () => {
  actAs("admin-read");
  const res = await nodesIdRoute.POST(
    new Request("http://localhost/api/admin/nodes/does-not-exist", {
      method: "POST",
      body: JSON.stringify({ isDefault: true }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: "does-not-exist" } },
  );
  assert.equal(res.status, 403, "只读管理员修改节点必须 403（应在查库前就被拦）");
});

test("回归 4：只读管理员不得读取人员管理列表（manage_users_read 未被扩大）", async () => {
  actAs("admin-read");
  const res = await usersRoute.GET();
  assert.equal(res.status, 403, "只读存储管理员不得读取人员管理列表");
});

// ---------------------------------------------------------------------------
// 四、静态护栏：防止 S-1 被回退
// ---------------------------------------------------------------------------

test("护栏：Class B 路由的 GET 用 read 权限、POST 用 write 权限、HEAD 必须鉴权", () => {
  const src = fs.readFileSync(routeSourcePath, "utf8");
  const getStart = src.indexOf("export async function GET()");
  const postStart = src.indexOf("export async function POST(");
  const headStart = src.indexOf("export async function HEAD(");

  const getBlock = src.slice(getStart, postStart);
  // POST 的函数体必须**只到下一个导出函数为止**：
  // 早先这里切到文件末尾，而 HEAD 处理器排在 POST 之后且同样使用只读权限，
  // 于是 S-3 修复（给 HEAD 加鉴权）会被误判成「POST 用了只读权限」。
  // 护栏的意图是「每个处理器各自的权限」，因此必须按处理器精确切分。
  const postBlock = src.slice(postStart, headStart > postStart ? headStart : undefined);

  assert.ok(
    getBlock.includes('requirePermission("manage_nodes_read")'),
    "GET 必须使用 manage_nodes_read",
  );
  assert.ok(
    postBlock.includes('requirePermission("manage_nodes_write")'),
    "POST 必须使用 manage_nodes_write（S-1 修复护栏）",
  );
  assert.ok(
    !postBlock.includes('requirePermission("manage_nodes_read")'),
    "POST 不得再使用只读权限",
  );

  // S-3 护栏：HEAD 处理器必须鉴权（此前完全无鉴权，会泄露埋点开关状态）
  assert.ok(headStart > 0, "HEAD 处理器必须存在");
  const headBlock = src.slice(headStart);
  assert.ok(
    headBlock.includes('requirePermission("manage_nodes_read")'),
    "HEAD 必须鉴权且使用 manage_nodes_read（S-3 修复护栏）",
  );
});
