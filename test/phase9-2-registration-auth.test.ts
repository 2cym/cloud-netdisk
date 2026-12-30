/**
 * Phase 9.2 · 独立最终审计：注册与开放 API 登录的一致性。
 *
 * B-1（低，可用性）· 开放 API 登录（/api/open/login）**不对 email 做小写化**，
 *      而注册（/api/register）与 Web 登录（lib/auth.ts 的 authorize）都做了
 *      → 同一个账号用大写 email 在网页能登录、在开放 API 却 401。
 *
 * B-2（低，错误码）· 注册是「先查后写」：
 *      SELECT ... WHERE email = ? → 无 → INSERT
 *      并发注册同一 email 时，双方都查不到 → 第二个 INSERT 撞 email 唯一约束
 *      → 未捕获的 SQLite 错误变成 **500**，而正常路径是 409 email_exists。
 *      排障方向完全错误（用户以为是服务端故障，其实是邮箱已被占用）。
 *
 * 全程使用真实路由 + 真实 node:sqlite，不访问任何外部服务。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";
import { hashPassword } from "../lib/crypto.ts";

const INVITE_CODE = "*&*Caoym@";

const state: { env: any } = { env: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

const registerRoute = await import("../app/api/register/route.ts");
const openLoginRoute = await import("../app/api/open/login/route.ts");

let sqlite: DatabaseSync;
const here = path.dirname(fileURLToPath(import.meta.url));

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  state.env = { DB: makeD1Shim(sqlite), AUTH_SECRET: "test-secret" };
});

after(() => {
  sqlite?.close();
});

function registerReq(email: string, password = "dav-password-123") {
  return new Request("http://localhost/api/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, inviteCode: INVITE_CODE }),
  });
}

function loginReq(email: string, password = "dav-password-123") {
  return new Request("http://localhost/api/open/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
}

test("B-1 开放 API 登录必须与注册/Web 登录使用同一套 email 归一化", async () => {
  // 注册（内部会小写化）
  const reg = await registerRoute.POST(registerReq("Case.User@Example.com"));
  assert.equal(reg.status, 201, `注册应成功，实际 ${reg.status} ${await reg.clone().text()}`);

  // 库里存的是小写
  const row = sqlite.prepare("SELECT email FROM users WHERE email = ?").get("case.user@example.com") as any;
  assert.ok(row, "注册后库里应存在小写邮箱");

  // 开放 API 登录：**大写**输入也必须能登录（与 Web 登录 authorize 的行为一致）
  const login = await openLoginRoute.POST(loginReq("Case.User@Example.com"));
  assert.equal(
    login.status,
    200,
    `开放 API 登录必须接受与注册等价的 email 写法，实际 ${login.status} ${await login.clone().text()}`,
  );
  const body = (await login.json()) as { token: string; user: { email: string } };
  assert.ok(body.token?.startsWith("sk_"), "应返回开放 API 令牌");
  assert.equal(body.user.email, "case.user@example.com", "返回的用户邮箱应为库里的规范形式");
});

test("B-2 并发注册同一 email 必须返回 409 而不是 500", async () => {
  const email = "race@example.com";
  const results = await Promise.all([
    registerRoute.POST(registerReq(email)),
    registerRoute.POST(registerReq(email)),
  ]);

  for (const r of results) {
    assert.ok(
      r.status === 201 || r.status === 409,
      `并发注册的结果必须是 201 或 409，实际 ${r.status} ${await r.clone().text()}`,
    );
    assert.notEqual(
      r.status,
      500,
      "唯一约束冲突必须翻译成 409 email_exists，而不是 500（排障方向完全不同）",
    );
  }

  // 库里只能有一行
  const rows = sqlite
    .prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?")
    .get(email) as any;
  assert.equal(Number(rows.n), 1, "并发注册后必须只有一行（email 唯一约束兜底）");
});

test("B-3 重复注册（串行）必须返回 409 email_exists", async () => {
  const email = "dup@example.com";
  const first = await registerRoute.POST(registerReq(email));
  assert.equal(first.status, 201);
  const second = await registerRoute.POST(registerReq(email));
  assert.equal(second.status, 409, `重复注册应返回 409，实际 ${second.status}`);
  const body = (await second.json()) as { error?: string };
  assert.equal(body.error, "email_exists");
});

test("B-4 护栏：注册路由必须把唯一约束冲突翻译成 409", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(path.join(here, "..", "app", "api", "register", "route.ts"), "utf8");
  assert.ok(/email_exists/.test(src), "注册路由必须保留 email_exists 错误码");

  // 注意：不能用 /catch/ 全文匹配 —— `await req.json().catch(() => null)` 也会命中，
  // 那样护栏就是假阳性。必须要求 **insert 之后**存在 catch。
  const insertAt = src.indexOf("db.insert(users)");
  assert.ok(insertAt > 0, "注册路由必须真的执行 insert");
  const after = src.slice(insertAt, insertAt + 800);
  assert.ok(
    /catch\s*(\([^)]*\))?\s*\{/.test(after),
    "注册路由必须在 insert 之后捕获唯一约束冲突并翻译成 409（不得让未捕获异常变成 500）",
  );
  assert.ok(
    /UNIQUE constraint failed/i.test(after),
    "捕获后必须识别 email 唯一约束冲突",
  );
});
