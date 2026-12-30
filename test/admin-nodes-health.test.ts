/**
 * GET /api/admin/nodes/[id]/health —— 存储节点健康检查测试。
 *
 * 纯读取接口，不修改数据库、不下载任何对象；向节点端点发一次 HEAD 探测。
 * 本测试通过替换 globalThis.fetch 来模拟节点端点的可达/不可达，
 * 不访问真实 B2、不消耗真实额度、不涉及存储节点读写路径；
 * 故「多节点隔离」不适用于本接口本身，但接口的多节点定位（按 nodeId 从库中取节点）
 * 需覆盖「节点不存在」「配置不完整」「端点不可达」等多节点场景。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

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

const healthRoute = await import("../app/api/admin/nodes/[id]/health/route.ts");

const state: { env: any; session: any } = { env: null, session: null };

const ADMIN_EMAIL = "cymcmx@outlook.com"; // lib/roles.ts 主管理员，恒通过权限检查
const ORDINARY_EMAIL = "ordinary@example.com"; // 普通用户，无 admin 角色
// 非主管理员的 admin 角色：用于验证 hasPermission 的 granted / explicit-none / invalid 三个分支
const ADMIN_READ_EMAIL = "admin-read@example.com"; // permissions = ["manage_nodes_read"]
const ADMIN_NONE_EMAIL = "admin-none@example.com"; // permissions = ["__none__"]（显式无权限）
const ADMIN_BAD_EMAIL = "admin-bad@example.com"; // permissions = 'not-json'（数据损坏）

let sqlite: DatabaseSync;
let originalFetch: typeof globalThis.fetch;
const here = path.dirname(fileURLToPath(import.meta.url));

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  // 主管理员：拥有 manage_nodes_read（legacy-unset '[]'，主管理员硬编码 true）
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-admin', '主管理员', ?, 'h', 'admin', 0, 1073741824, '[]', 'sk_admin')`,
    )
    .run(ADMIN_EMAIL);
  // 普通用户：role='user'，hasPermission 早于任何权限解析返回 false
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-user', '普通用户', ?, 'h', 'user', 0, 1073741824, '[]', 'sk_user')`,
    )
    .run(ORDINARY_EMAIL);
  // 子管理员 A：role='admin' + 显式授予 manage_nodes_read → 应放行
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-admin-read', '只读子管理员', ?, 'h', 'admin', 0, 1073741824, '["manage_nodes_read"]', 'sk_admin_read')`,
    )
    .run(ADMIN_READ_EMAIL);
  // 子管理员 B：role='admin' + 显式无权限哨兵 → 应拒绝
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-admin-none', '无权限子管理员', ?, 'h', 'admin', 0, 1073741824, '["__none__"]', 'sk_admin_none')`,
    )
    .run(ADMIN_NONE_EMAIL);
  // 子管理员 C：role='admin' + 权限数据损坏（非法 JSON）→ 应 fail-closed 拒绝
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-admin-bad', '坏权限子管理员', ?, 'h', 'admin', 0, 1073741824, 'not-json', 'sk_admin_bad')`,
    )
    .run(ADMIN_BAD_EMAIL);

  // 健康节点：配置完整
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES ('n-healthy', '健康节点', 'https://s3.example.com', 'us-east-1', 'ak', 'sk', 'bucket', 1, 0)`,
    )
    .run();
  // 不完整节点：缺 endpoint / access_key / secret_key / bucket_name
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES ('n-incomplete', '不完整节点', '', 'us-east-1', '', '', '', 1, 0)`,
    )
    .run();
  // 不可达节点：配置完整但端点不可达
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES ('n-unreachable', '不可达节点', 'https://s3.dead.example.com', 'us-east-1', 'ak', 'sk', 'bucket', 1, 0)`,
    )
    .run();

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
  };

  originalFetch = globalThis.fetch;
});

after(() => {
  globalThis.fetch = originalFetch;
  sqlite?.close();
});

function setSession(email: string, role: string, id: string) {
  state.session = {
    user: { id, email, name: "测试", role, permissions: "[]" },
  };
}

function mockFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  globalThis.fetch = impl as any;
}

async function getHealth(nodeId: string) {
  return healthRoute.GET(
    new Request("http://localhost/api/admin/nodes/x"),
    { params: { id: nodeId } },
  );
}

async function jsonBody(res: Response) {
  return (await res.json()) as {
    id?: string;
    name?: string;
    healthy?: boolean;
    checks: Record<string, { ok: boolean; detail?: string }>;
    error?: string;
  };
}

// =====================================================================
// H-1 鉴权：未登录 → 401
// =====================================================================

test("H-1 未登录返回 401", async () => {
  state.session = null;
  const res = await getHealth("n-healthy");
  assert.equal(res.status, 401, "未登录必须拒绝");
});

// =====================================================================
// H-2 鉴权：普通用户 → 403（非 admin 角色，hasPermission 短路为 false）
// =====================================================================

test("H-2 普通用户无 manage_nodes_read 返回 403", async () => {
  setSession(ORDINARY_EMAIL, "user", "u-user");
  const res = await getHealth("n-healthy");
  assert.equal(res.status, 403, "普通用户必须被拒绝");
});

// =====================================================================
// H-3 节点不存在 → 404
// =====================================================================

test("H-3 节点不存在返回 404", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  const res = await getHealth("n-nonexistent");
  assert.equal(res.status, 404, "不存在的节点必须返回 404");
  const body = await jsonBody(res);
  assert.equal(body.error, "not_found");
});

// =====================================================================
// H-4 配置不完整 → healthy: false，不发起 fetch 探测
// =====================================================================

test("H-4 配置不完整的节点：healthy=false，不发起任何端点探测", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  let fetchCalled = 0;
  mockFetch(async () => {
    fetchCalled += 1;
    return new Response(null, { status: 200 });
  });

  const res = await getHealth("n-incomplete");
  assert.equal(res.status, 200);
  const body = await jsonBody(res);
  assert.equal(body.healthy, false, "配置不完整不得标记为健康");
  assert.equal(body.checks.config.ok, false);
  assert.equal(fetchCalled, 0, "配置不完整时不得发起端点探测");
});

// =====================================================================
// H-5 端点返回 2xx → healthy: true
// =====================================================================

test("H-5 端点返回 200：healthy=true，checks.reachable.ok=true", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  let fetchedUrl: string | null = null;
  let fetchedMethod: string | null = null;
  mockFetch(async (input, init) => {
    fetchedUrl = String(input);
    fetchedMethod = (init as any)?.method ?? null;
    return new Response(null, { status: 200 });
  });

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200);
  const body = await jsonBody(res);
  assert.equal(body.healthy, true);
  assert.equal(body.checks.config.ok, true);
  assert.equal(body.checks.reachable.ok, true);
  assert.equal(fetchedUrl, "https://s3.example.com", "探测应打向节点自己的 endpoint");
  assert.equal(fetchedMethod, "HEAD", "健康探测必须使用 HEAD，不消耗下载流量");
});

// =====================================================================
// H-6 端点返回 5xx → healthy: false（500 以上不视为可达）
// =====================================================================

test("H-6 端点返回 500：healthy=false，checks.reachable.ok=false", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  mockFetch(async () => new Response(null, { status: 500 }));

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200);
  const body = await jsonBody(res);
  assert.equal(body.healthy, false, "5xx 不得视为可达");
  assert.equal(body.checks.reachable.ok, false);
  assert.equal(body.checks.reachable.detail, "HTTP 500");
});

// =====================================================================
// H-7 端点返回 4xx → healthy: true（4xx 表示端点响应了，仅不可达才算不健康）
// =====================================================================

test("H-7 端点返回 404：healthy=true（端点响应了，视为可达）", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  mockFetch(async () => new Response(null, { status: 404 }));

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200);
  const body = await jsonBody(res);
  assert.equal(body.healthy, true, "4xx 表示端点可达，不应标记为不健康");
  assert.equal(body.checks.reachable.ok, true);
  assert.equal(body.checks.reachable.detail, "HTTP 404");
});

// =====================================================================
// H-8 网络错误 → healthy: false
// =====================================================================

test("H-8 端点网络错误：healthy=false，不抛出 500", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  mockFetch(async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:443");
  });

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200, "端点不可达时应返回 200 + unhealthy，而非 500");
  const body = await jsonBody(res);
  assert.equal(body.healthy, false);
  assert.equal(body.checks.reachable.ok, false);
  assert.ok(
    String(body.checks.reachable.detail).includes("ECONNREFUSED"),
    `应保留原始错误详情，实际：${body.checks.reachable.detail}`,
  );
});

// =====================================================================
// H-9 多节点隔离：探测只打向被查询的那一节点，不跨节点
// =====================================================================

test("H-9 多节点隔离：查询节点 A 时只探测 A 的 endpoint，不碰节点 B", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  const hits: string[] = [];
  mockFetch(async (input) => {
    hits.push(String(input));
    return new Response(null, { status: 200 });
  });

  // 先查节点 A
  const resA = await getHealth("n-healthy");
  assert.equal(resA.status, 200);
  // 再查节点 B（不可达节点，但 mock 返回 200 以隔离「端点本身是否可达」的变量）
  const resB = await getHealth("n-unreachable");
  assert.equal(resB.status, 200);

  assert.equal(hits.length, 2, "每次查询恰好发起一次探测");
  assert.equal(hits[0], "https://s3.example.com", "第一次应只打向 n-healthy 的 endpoint");
  assert.equal(
    hits[1],
    "https://s3.dead.example.com",
    "第二次应只打向 n-unreachable 的 endpoint，不得跨节点",
  );
});

// =====================================================================
// H-10 响应字段完整性
// =====================================================================

test("H-10 响应包含 id、name、healthy、checks（config + reachable）", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  mockFetch(async () => new Response(null, { status: 200 }));

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200);
  const body = await jsonBody(res);
  assert.equal(body.id, "n-healthy");
  assert.equal(body.name, "健康节点");
  assert.equal(typeof body.healthy, "boolean");
  assert.equal(typeof body.checks.config.ok, "boolean");
  assert.equal(typeof body.checks.reachable.ok, "boolean");
  assert.equal(typeof body.checks.reachable.detail, "string");
});

// =====================================================================
// H-11 ~ H-13：非主管理员的 admin 角色（hasPermission 的三个分支）
//
// 为什么要单独覆盖：
// H-1/H-2 只走了「未登录」与「role='user' 短路」两条路径，
// **完全没有触及** hasPermission 里 granted / explicit-none / invalid
// 三个真正做权限匹配的分支。若这里的实现写错（例如把
// explicit-none 当成 granted），H-1~H-10 会全部照常通过 ——
// 测试缺口不会让任何用例失败。
//
// 覆盖策略（依据本项目已有的红队经验）：
// - 受限角色必须用**非主管理员邮箱**，绕开 isMainAdmin() 的硬编码短路；
// - 必须用**非空权限数组**，绕开 legacy-unset 的「空 = 全部权限」兼容分支。
// =====================================================================

test("H-11 非主管理员 admin + 显式授予 manage_nodes_read：放行", async () => {
  setSession(ADMIN_READ_EMAIL, "admin", "u-admin-read");
  mockFetch(async () => new Response(null, { status: 200 }));

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 200, "被显式授予 manage_nodes_read 的子管理员必须放行");
  const body = await jsonBody(res);
  assert.equal(body.id, "n-healthy");
  assert.equal(body.healthy, true);
});

test("H-12 非主管理员 admin + 显式无权限哨兵：403（fail-closed）", async () => {
  setSession(ADMIN_NONE_EMAIL, "admin", "u-admin-none");
  let fetchCalled = 0;
  mockFetch(async () => {
    fetchCalled += 1;
    return new Response(null, { status: 200 });
  });

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 403, "显式无权限必须被拒绝");
  const body = await jsonBody(res);
  assert.equal(body.error, "forbidden");
  assert.equal(fetchCalled, 0, "被拒请求不得发起任何端点探测");
});

test("H-13 非主管理员 admin + 权限数据损坏（非法 JSON）：403（fail-closed）", async () => {
  setSession(ADMIN_BAD_EMAIL, "admin", "u-admin-bad");
  let fetchCalled = 0;
  mockFetch(async () => {
    fetchCalled += 1;
    return new Response(null, { status: 200 });
  });

  const res = await getHealth("n-healthy");
  assert.equal(res.status, 403, "权限数据损坏时必须保守拒绝，不得静默放行");
  const body = await jsonBody(res);
  assert.equal(body.error, "forbidden");
  assert.equal(fetchCalled, 0, "被拒请求不得发起任何端点探测");
});
