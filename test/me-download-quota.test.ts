/**
 * GET /api/me/download-quota —— 当前用户的每日下载配额状态。
 *
 * 纯读取接口，不产生任何写入，也不涉及存储节点读写；
 * 多节点隔离不适用于本接口（只读用户配额表），此处只验证
 * 配额读取、主管理员豁免、未登录拒绝三条行为契约。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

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

const route = await import("../app/api/me/download-quota/route.ts");

let sqlite: DatabaseSync;
const here = path.dirname(fileURLToPath(import.meta.url));

const ORDINARY_EMAIL = "ordinary@example.com";
const ADMIN_EMAIL = "cymcmx@outlook.com"; // lib/roles.ts 里的主管理员

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  // 普通用户：配额 100 字节
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token, download_quota_bytes)
       VALUES ('u-ord', '普通用户', ?, 'h', 'user', 0, 1073741824, '[]', 'sk_ord', 100)`,
    )
    .run(ORDINARY_EMAIL);
  // 主管理员：无配额（null = 不限）
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token, download_quota_bytes)
       VALUES ('u-admin', '主管理员', ?, 'h', 'admin', 0, 1073741824, '[]', 'sk_admin', NULL)`,
    )
    .run(ADMIN_EMAIL);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
  };
});

after(() => {
  sqlite?.close();
});

function setSession(email: string, role: string, id: string) {
  state.session = {
    user: { id, email, name: "测试", role, permissions: "[]" },
  };
}

const today = new Date().toISOString().slice(0, 10);

test("未登录返回 401", async () => {
  state.session = null;
  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 401, "未登录必须拒绝");
});

test("普通用户：有配额时返回已用/配额/剩余/重置倒计时", async () => {
  setSession(ORDINARY_EMAIL, "user", "u-ord");
  sqlite
    .prepare(
      `INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, 30)`,
    )
    .run("u-ord", today);

  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    day: string;
    quotaBytes: number | null;
    usedToday: number;
    remainingBytes: number | null;
    isExempt: boolean;
    resetInSeconds: number;
  };
  assert.equal(body.day, today, "日键应为当前 UTC 日");
  assert.equal(body.quotaBytes, 100, "配额应为 100");
  assert.equal(body.usedToday, 30, "今日已用应为 30");
  assert.equal(body.remainingBytes, 70, "剩余应为 70");
  assert.equal(body.isExempt, false, "普通用户不豁免");
  assert.ok(
    Number.isFinite(body.resetInSeconds) && body.resetInSeconds > 0,
    `重置倒计时应为正数，实际: ${body.resetInSeconds}`,
  );
});

test("普通用户：配额刚好用完时 remaining 为 0，不是 null", async () => {
  // 重置：确保 u-ord 有配额 100（前面的“无配额”用例会把它置 NULL）
  sqlite
    .prepare(`UPDATE users SET download_quota_bytes = 100 WHERE id = 'u-ord'`)
    .run();
  // 今天已用 100，刚好用完
  sqlite
    .prepare(
      `INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, 100)
       ON CONFLICT(user_id, day) DO UPDATE SET bytes = 100`,
    )
    .run("u-ord", today);
  setSession(ORDINARY_EMAIL, "user", "u-ord");

  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    quotaBytes: number | null;
    usedToday: number;
    remainingBytes: number | null;
    isExempt: boolean;
  };
  assert.equal(body.quotaBytes, 100, "配额应为 100");
  assert.equal(body.usedToday, 100, "今日已用应为 100");
  assert.equal(body.remainingBytes, 0, "刚好用完时剩余应为 0");
  assert.equal(body.isExempt, false, "普通用户不豁免");
});

test("普通用户：无配额（null）时 quota 与 remaining 均为 null，isExempt 为 false", async () => {
  sqlite
    .prepare(`UPDATE users SET download_quota_bytes = NULL WHERE id = 'u-ord'`)
    .run();
  setSession(ORDINARY_EMAIL, "user", "u-ord");

  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    quotaBytes: number | null;
    usedToday: number;
    remainingBytes: number | null;
    isExempt: boolean;
  };
  assert.equal(body.quotaBytes, null, "未设限应返回 null");
  assert.equal(body.remainingBytes, null, "不限时剩余也为 null");
  assert.equal(body.isExempt, false, "普通用户不豁免");
});

test("主管理员：isExempt 为 true，remaining 为 null 即使配额为 null", async () => {
  setSession(ADMIN_EMAIL, "admin", "u-admin");
  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    quotaBytes: number | null;
    remainingBytes: number | null;
    isExempt: boolean;
  };
  assert.equal(body.isExempt, true, "主管理员应豁免");
  assert.equal(body.remainingBytes, null, "豁免时剩余为 null");
  assert.equal(body.quotaBytes, null, "主管理员配额为 null");
});

// =====================================================================
// 用户数据隔离：接口只能返回「当前登录用户自己」的配额状态
// =====================================================================

test("用户数据隔离：只返回当前登录用户自己的配额，不泄漏他人数据", async () => {
  // 另一个用户：有配额 500 且今日已用 200
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token, download_quota_bytes)
       VALUES ('u-other', '他人', 'other@example.com', 'h', 'user', 0, 1073741824, '[]', 'sk_other', 500)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, 200)`,
    )
    .run("u-other", today);

  // 当前登录用户：配额 100，已用 30
  sqlite
    .prepare(
      `UPDATE users SET download_quota_bytes = 100 WHERE id = 'u-ord'`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, 30)
       ON CONFLICT(user_id, day) DO UPDATE SET bytes = 30`,
    )
    .run("u-ord", today);
  setSession(ORDINARY_EMAIL, "user", "u-ord");

  const res = await route.GET(
    new Request("http://localhost/api/me/download-quota"),
  );
  assert.equal(res.status, 200);
  const raw = await res.text();
  const body = JSON.parse(raw) as {
    userId: string;
    quotaBytes: number | null;
    usedToday: number;
    remainingBytes: number | null;
  };

  assert.equal(body.userId, "u-ord", "返回的必须是当前登录用户自己的 id");
  assert.equal(body.quotaBytes, 100, "配额必须是自己的（不是他人的 500）");
  assert.equal(body.usedToday, 30, "已用量必须是自己的（不是他人的 200）");
  assert.equal(body.remainingBytes, 70, "剩余必须是自己的");
  assert.ok(
    !raw.includes("u-other") && !raw.includes("other@example.com"),
    "响应不得泄漏其他用户的 id 或邮箱",
  );
});
