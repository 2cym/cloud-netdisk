/**
 * 分享有效期 + 下载次数上限（第四阶段新增功能）与 S-3 修复。
 *
 * 覆盖三层：
 *   A. 纯逻辑（lib/share-limits.ts）：有效期/上限的取值解析与状态判定；
 *   B. 集成（真实路由 + 真实 node:sqlite + 假 S3）：创建、复用、过期、
 *      次数上限、并发、上限内正常下载、失败归还计数；
 *   C. S-3 修复：Class B 的 HEAD 处理器必须鉴权（此前完全无鉴权）。
 *
 * 关键口径断言：
 *   - 上限判定与计数是**同一条原子语句** → 并发下不可能两个都越过上限；
 *   - 断点续传的续传段不重复计数（沿用既有 isFirstRangeSegment 口径）；
 *   - 上游失败时归还已占用的次数（一个字节都没传出去就不该算数）。
 *
 * 全程使用假 S3，**不访问真实 B2、不消耗任何额度**。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const OWNER = "user-owner";
const OWNER_EMAIL = "owner@example.com";
const ADMIN_READ = "user-admin-read";
const ADMIN_READ_EMAIL = "ops-reader@example.com";
const CONTENT = "0123456789ABCDEFGHIJ"; // 20 bytes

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

const uploadRoute = await import("../app/api/upload/route.ts");
const sharesRoute = await import("../app/api/shares/route.ts");
const shareMetaRoute = await import("../app/api/s/[token]/route.ts");
const shareDownloadRoute = await import("../app/api/s/[token]/download/route.ts");
const classBRoute = await import("../app/api/admin/usage/class-b/route.ts");
const {
  isShareExpired,
  isShareLimitReached,
  remainingDownloads,
  resolveExpiry,
  resolveMaxDownloads,
  shareStatus,
} = await import("../lib/share-limits.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const NODE = "node-sl";
const here = path.dirname(fileURLToPath(import.meta.url));

function sessionAs(id: string, email: string, role: "user" | "admin" = "user") {
  state.session = { user: { id, email, name: id, role } };
}

function shareRow(token: string): any {
  return sqlite.prepare("SELECT * FROM shares WHERE token = ?").get(token) as any;
}

function downloadCountOf(token: string): number {
  const row = shareRow(token);
  return row ? Number(row.download_count ?? 0) : -1;
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3 = await startFakeS3("SL");

  const insertUser = sqlite.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, 'x', ?, 0, 1073741824, ?, ?)`,
  );
  insertUser.run(OWNER, "所有者", OWNER_EMAIL, "user", "[]", "sk_owner");
  insertUser.run(ADMIN_READ, "只读管理员", ADMIN_READ_EMAIL, "admin", '["manage_nodes_read"]', "sk_read");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES (?, ?, ?, 'us-west-004', 'ak', 'sk', 'bucket-sl', 1, 1)`,
    )
    .run(NODE, "节点SL", s3.url);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak",
    B2_SECRET_ACCESS_KEY: "sk",
    B2_BUCKET_NAME: "bucket-sl",
  };

  sessionAs(OWNER, OWNER_EMAIL);
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

async function upload(name: string, content = CONTENT): Promise<string> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = 3;
      return arr;
    }
    return original.call(globalThis.crypto, arr);
  };
  try {
    const res = await uploadRoute.PUT(
      new Request("http://localhost/api/upload?name=" + encodeURIComponent(name), {
        method: "PUT",
        body: content,
        headers: {
          "content-type": "text/plain",
          "content-length": String(Buffer.byteLength(content)),
        },
      }),
    );
    assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
    return ((await res.json()) as { id: string }).id;
  } finally {
    (globalThis.crypto as any).getRandomValues = original;
  }
}

function createShare(body: Record<string, unknown>) {
  return sharesRoute.POST(
    new Request("http://localhost/api/shares", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

// =====================================================================
// A. 纯逻辑
// =====================================================================

test("A1 resolveExpiry：省略/0 = 永久，1..720 合法，越界无效", () => {
  const now = new Date("2026-12-26T00:00:00.000Z");

  const none = resolveExpiry(undefined, now);
  assert.equal(none.ok, true);
  assert.equal((none as any).expiresAt, null, "省略 = 永久");

  const zero = resolveExpiry(0, now);
  assert.equal(zero.ok, true);
  assert.equal((zero as any).expiresAt, null, "0 = 永久");

  const one = resolveExpiry(1, now);
  assert.equal(one.ok, true);
  assert.equal(
    (one as any).expiresAt.getTime() - now.getTime(),
    3600_000,
    "1 小时",
  );

  const max = resolveExpiry(720, now);
  assert.equal(max.ok, true, "720 小时（30 天）应合法");

  assert.equal(resolveExpiry(721, now).ok, false, "超过 30 天必须拒绝");
  assert.equal(resolveExpiry(-1, now).ok, false, "负数必须拒绝");
  assert.equal(resolveExpiry(Number.NaN, now).ok, false);
  assert.equal(resolveExpiry("abc" as any, now).ok, false);
});

test("A2 resolveMaxDownloads：省略/0 = 不限，1..10000 合法，越界无效", () => {
  const none = resolveMaxDownloads(undefined);
  assert.equal(none.ok, true);
  assert.equal((none as any).maxDownloads, null);

  const zero = resolveMaxDownloads(0);
  assert.equal(zero.ok, true);
  assert.equal((zero as any).maxDownloads, null);

  const one = resolveMaxDownloads(1);
  assert.equal(one.ok, true);
  assert.equal((one as any).maxDownloads, 1);

  assert.equal(resolveMaxDownloads(10000).ok, true);
  assert.equal(resolveMaxDownloads(10001).ok, false, "超过上限必须拒绝");
  assert.equal(resolveMaxDownloads(-1).ok, false);
  assert.equal(resolveMaxDownloads(Number.NaN).ok, false);
});

test("A3 状态判定：过期优先，其次次数上限；剩余次数正确", () => {
  const now = new Date("2026-12-26T00:00:00.000Z");
  const past = new Date("2026-12-25T00:00:00.000Z");
  const future = new Date("2026-12-27T00:00:00.000Z");

  assert.equal(isShareExpired({ expiresAt: past }, now), true);
  assert.equal(isShareExpired({ expiresAt: future }, now), false);
  assert.equal(isShareExpired({ expiresAt: null }, now), false);

  assert.equal(isShareLimitReached({ downloadCount: 5, maxDownloads: 5 }), true);
  assert.equal(isShareLimitReached({ downloadCount: 4, maxDownloads: 5 }), false);
  assert.equal(isShareLimitReached({ downloadCount: 999, maxDownloads: null }), false, "不限次永远不算到达");

  assert.equal(shareStatus({ expiresAt: past, downloadCount: 9, maxDownloads: 1 }, now), "expired");
  assert.equal(shareStatus({ expiresAt: future, downloadCount: 9, maxDownloads: 1 }, now), "limit_reached");
  assert.equal(shareStatus({ expiresAt: future, downloadCount: 0, maxDownloads: 1 }, now), "active");

  assert.equal(remainingDownloads({ downloadCount: 3, maxDownloads: 10 }), 7);
  assert.equal(remainingDownloads({ downloadCount: 3, maxDownloads: null }), null);
});

// =====================================================================
// B. 集成：创建 / 复用 / 有效期 / 次数上限
// =====================================================================

test("B1 创建分享：有效期与次数上限都落库，并在列表里可见", async () => {
  const fileId = await upload("b1.txt");
  const res = await createShare({ fileId, expiresInHours: 24, maxDownloads: 5 });
  assert.equal(res.status, 201, `创建失败: ${await res.clone().text()}`);
  const body = (await res.json()) as any;
  assert.ok(body.token, "必须返回 token");
  assert.equal(body.maxDownloads, 5);

  const row = shareRow(body.token);
  assert.ok(row, "分享行必须存在");
  assert.equal(Number(row.max_downloads), 5);
  assert.ok(row.expires_at, "expires_at 必须被写入（此前该列从不写入）");

  const list = (await (await sharesRoute.GET()).json()) as any;
  const item = list.shares.find((s: any) => s.token === body.token);
  assert.ok(item, "列表必须包含该分享");
  assert.equal(item.maxDownloads, 5);
  assert.equal(item.status, "active");
  assert.equal(item.remainingDownloads, 5);
});

test("B2 非法取值：有效期与次数上限越界都必须 400 且不落库", async () => {
  const fileId = await upload("b2.txt");
  const before = (
    sqlite.prepare("SELECT COUNT(*) AS n FROM shares").get() as any
  ).n;

  const badExpiry = await createShare({ fileId, expiresInHours: 100000 });
  assert.equal(badExpiry.status, 400);
  assert.equal(((await badExpiry.json()) as any).error, "invalid_expiry");

  const badLimit = await createShare({ fileId, maxDownloads: 100000 });
  assert.equal(badLimit.status, 400);
  assert.equal(((await badLimit.json()) as any).error, "invalid_max_downloads");

  const after = (sqlite.prepare("SELECT COUNT(*) AS n FROM shares").get() as any).n;
  assert.equal(after, before, "被拒绝的请求不得留下任何分享行");
});

test("B3 复用已有分享时，新指定的限制必须落到同一条分享上", async () => {
  const fileId = await upload("b3.txt");
  const first = (await (await createShare({ fileId })).json()) as any;
  assert.equal(shareRow(first.token).max_downloads, null, "默认不限");

  const second = (await (await createShare({ fileId, maxDownloads: 3, expiresInHours: 48 })).json()) as any;
  assert.equal(second.token, first.token, "同一文件应复用同一条分享");

  const row = shareRow(first.token);
  assert.equal(Number(row.max_downloads), 3, "复用时必须把新上限落上去");
  assert.ok(row.expires_at, "复用时必须把新有效期落上去");
});

test("B4 过期分享：下载与元数据接口都必须 410", async () => {
  const fileId = await upload("b4.txt");
  const created = (await (await createShare({ fileId, expiresInHours: 1 })).json()) as any;
  // 把过期时间改到过去（模拟时间流逝）
  // 注意：drizzle 的 timestamp 模式存的是**秒**，不是毫秒
  sqlite
    .prepare("UPDATE shares SET expires_at = ? WHERE token = ?")
    .run(Math.floor((Date.now() - 1000) / 1000), created.token);

  const meta = await shareMetaRoute.GET(
    new Request(`http://localhost/api/s/${created.token}`),
    { params: { token: created.token } },
  );
  assert.equal(meta.status, 410);
  assert.equal(((await meta.json()) as any).error, "share_expired");

  const dl = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${created.token}/download`),
    { params: { token: created.token } },
  );
  assert.equal(dl.status, 410, "过期分享不得还能下载");
  assert.equal(((await dl.json()) as any).error, "share_expired");
  assert.equal(downloadCountOf(created.token), 0, "过期分享不得计数");
});

test("B5 次数上限：达到上限后下载与元数据接口都必须 410", async () => {
  const fileId = await upload("b5.txt");
  const created = (await (await createShare({ fileId, maxDownloads: 1 })).json()) as any;

  // 第一次：放行
  const first = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${created.token}/download`),
    { params: { token: created.token } },
  );
  assert.equal(first.status, 200);
  assert.equal(downloadCountOf(created.token), 1);

  // 第二次：已达上限
  const second = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${created.token}/download`),
    { params: { token: created.token } },
  );
  assert.equal(second.status, 410);
  assert.equal(((await second.json()) as any).error, "share_limit_reached");
  assert.equal(downloadCountOf(created.token), 1, "被拒的请求不得计数");

  const meta = await shareMetaRoute.GET(
    new Request(`http://localhost/api/s/${created.token}`),
    { params: { token: created.token } },
  );
  assert.equal(meta.status, 410, "元数据接口也必须挡住已达上限的分享");
  assert.equal(((await meta.json()) as any).error, "share_limit_reached");
});

test("B6 续传段不重复计数（沿用既有 isFirstRangeSegment 口径）", async () => {
  const fileId = await upload("b6.txt", "0123456789ABCDEFGHIJKLMNOPQRST");
  const created = (await (await createShare({ fileId, maxDownloads: 10 })).json()) as any;

  const seg1 = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${created.token}/download`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { token: created.token } },
  );
  assert.equal(seg1.status, 206);
  assert.equal(downloadCountOf(created.token), 1, "首个分段算一次");

  const seg2 = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${created.token}/download`, {
      headers: { range: "bytes=10-19" },
    }),
    { params: { token: created.token } },
  );
  assert.equal(seg2.status, 206);
  assert.equal(downloadCountOf(created.token), 1, "续传段不得重复计数");
});

test("B7 上游失败时归还已占用的次数", async () => {
  const fileId = await upload("b7.txt");
  const created = (await (await createShare({ fileId, maxDownloads: 5 })).json()) as any;

  s3.failGet = { status: 403, body: "cap exceeded" };
  try {
    const res = await shareDownloadRoute.GET(
      new Request(`http://localhost/api/s/${created.token}/download`),
      { params: { token: created.token } },
    );
    assert.ok(res.status >= 500, `上游拒绝必须映射成 5xx，实际 ${res.status}`);
  } finally {
    s3.failGet = null;
  }
  assert.equal(downloadCountOf(created.token), 0, "一个字节都没传出去，计数必须归还");
});

test("B8 并发：上限 1 时两个并发下载只能放行一个", async () => {
  const fileId = await upload("b8.txt");
  const created = (await (await createShare({ fileId, maxDownloads: 1 })).json()) as any;

  const [r1, r2] = await Promise.all([
    shareDownloadRoute.GET(
      new Request(`http://localhost/api/s/${created.token}/download`),
      { params: { token: created.token } },
    ),
    shareDownloadRoute.GET(
      new Request(`http://localhost/api/s/${created.token}/download`),
      { params: { token: created.token } },
    ),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 410], `并发下必须恰好放行一个，实际 ${statuses}`);
  assert.equal(downloadCountOf(created.token), 1, "计数必须恰好是 1");
});

test("B9 存量分享（max_downloads 为 NULL）行为不变：不限次", async () => {
  const fileId = await upload("b9.txt");
  const created = (await (await createShare({ fileId })).json()) as any;
  assert.equal(shareRow(created.token).max_downloads, null, "存量形态 = 不限");

  for (let i = 0; i < 3; i++) {
    const res = await shareDownloadRoute.GET(
      new Request(`http://localhost/api/s/${created.token}/download`),
      { params: { token: created.token } },
    );
    assert.equal(res.status, 200, `第 ${i + 1} 次下载必须放行`);
  }
  assert.equal(downloadCountOf(created.token), 3);
});

// =====================================================================
// C. S-3 修复：Class B 的 HEAD 必须鉴权
// =====================================================================

test("C1 S-3 修复：HEAD /api/admin/usage/class-b 未登录 → 401", async () => {
  state.session = null;
  const res = await classBRoute.HEAD();
  assert.equal(res.status, 401, "未登录不得获知埋点开关状态");
});

test("C2 S-3 修复：只读管理员可 HEAD（204/503），普通用户 → 403", async () => {
  sessionAs(ADMIN_READ, ADMIN_READ_EMAIL, "admin");
  const admin = await classBRoute.HEAD();
  assert.ok(
    admin.status === 204 || admin.status === 503,
    `只读管理员应得到埋点开关状态，实际 ${admin.status}`,
  );
  assert.ok(admin.headers.get("x-b2-usage-tracking"), "必须带 x-b2-usage-tracking 头");

  sessionAs(OWNER, OWNER_EMAIL, "user");
  const plain = await classBRoute.HEAD();
  assert.equal(plain.status, 403, "非管理员不得访问管理端点");
});

test("C3 护栏：Class B 路由的 GET / HEAD / POST 都必须有鉴权调用", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(
    path.join(here, "..", "app", "api", "admin", "usage", "class-b", "route.ts"),
    "utf8",
  );
  const guards = src.match(/requirePermission\("manage_nodes_(read|write)"\)/g) ?? [];
  assert.ok(
    guards.length >= 3,
    `GET / HEAD / POST 三个处理器都必须鉴权，实际只找到 ${guards.length} 处 requirePermission`,
  );
});
