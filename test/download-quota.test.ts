/**
 * 每用户每日下载流量配额（第四阶段新增功能）。
 *
 * 覆盖三层：
 *   A. 纯逻辑（lib/download-quota.ts）：UTC 日口径、字节数计算、豁免与零写入；
 *   B. 集成（真实路由 + 真实 node:sqlite + 假 S3）：5 个下载出口的拦截与计量；
 *   C. 静态护栏：所有下载出口都必须接入配额（防止将来新增出口时漏掉）。
 *
 * 关键口径断言：
 *   - 断点续传的各段互不重叠 → 分段下载的**总**计入量等于文件大小（不重复计费）；
 *   - 被拒绝的请求**不扣费**（用量保持不变）；
 *   - 上游失败（403/412/416）时归还预扣额度（一个字节都没传出去）；
 *   - 并发请求只有一个能越过配额线（原子扣减，不是「先查后写」）。
 *
 * 全程使用假 S3，**不访问真实 B2、不消耗任何额度**。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";
const PASSWORD = "dav-password-123";

// 受限用户（配额 100 字节）与不限额用户
const USER_Q = "user-quota";
const EMAIL_Q = "quota-user@example.com";
const TOKEN_Q = "sk_quota_token";
const USER_FREE = "user-free";
const EMAIL_FREE = "free-user@example.com";
const TOKEN_FREE = "sk_free_token";
const USER_MAIN = "user-main";

// 每行 20 字节，便于算术
const LINE = "0123456789ABCDEFGHIJ"; // 20 bytes
const CONTENT_60 = LINE + LINE + LINE; // 60 bytes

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

const downloadRoute = await import("../app/api/download/[id]/route.ts");
const folderDownloadRoute = await import("../app/api/download/folder/[id]/route.ts");
const shareDownloadRoute = await import("../app/api/s/[token]/download/route.ts");
const openDownloadRoute = await import("../app/api/open/download/[id]/route.ts");
const adminUsersRoute = await import("../app/api/admin/users/route.ts");
const adminUserRoute = await import("../app/api/admin/users/[id]/route.ts");
const { handleWebDAV } = await import("../lib/webdav/handler.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const {
  expectedDownloadBytes,
  readDownloadQuota,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
  utcDayKey,
} = await import("../lib/download-quota.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const NODE = "node-q";
const here = path.dirname(fileURLToPath(import.meta.url));

/** 直接读当日用量（绕过生产代码，断言落库结果） */
function usageOf(userId: string): number {
  const row = sqlite
    .prepare("SELECT bytes FROM download_quota_usage WHERE user_id = ? AND day = ?")
    .get(userId, utcDayKey()) as any;
  return row ? Number(row.bytes) : 0;
}

function usageRows(userId: string): number {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS n FROM download_quota_usage WHERE user_id = ?")
    .get(userId) as any;
  return Number(row?.n ?? 0);
}

/** 把某个用户的当日用量归零（用例之间隔离） */
function resetUsage(userId: string) {
  sqlite.prepare("DELETE FROM download_quota_usage WHERE user_id = ?").run(userId);
}

function setQuota(userId: string, bytes: number | null) {
  sqlite
    .prepare("UPDATE users SET download_quota_bytes = ? WHERE id = ?")
    .run(bytes, userId);
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3 = await startFakeS3("Q");

  const passwordHash = await hashPassword(PASSWORD);
  const insertUser = sqlite.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, download_quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, '[]', ?)`,
  );
  // 受限用户：每日下载配额 100 字节
  insertUser.run(USER_Q, "配额用户", EMAIL_Q, passwordHash, "user", 1073741824, 100, TOKEN_Q);
  // 不限额用户（存量账号的默认形态：download_quota_bytes 为 NULL）
  insertUser.run(USER_FREE, "不限用户", EMAIL_FREE, passwordHash, "user", 1073741824, null, TOKEN_FREE);
  // 主管理员：即使配了额度也必须豁免
  insertUser.run(USER_MAIN, "主管理员", MAIN_ADMIN_EMAIL, passwordHash, "admin", 1073741824, 100, "sk_main_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES (?, ?, ?, 'us-west-004', 'ak', 'sk', 'bucket-q', 1, 1)`,
    )
    .run(NODE, "节点Q", s3.url);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak",
    B2_SECRET_ACCESS_KEY: "sk",
    B2_BUCKET_NAME: "bucket-q",
  };

  state.session = { user: { id: USER_Q, email: EMAIL_Q, name: "配额用户", role: "user", permissions: "[]" } };
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

/** 上传一个文件，返回 file id */
async function upload(
  name: string,
  content = CONTENT_60,
  userId = USER_Q,
  email = EMAIL_Q,
): Promise<string> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = 7;
      return arr;
    }
    return original.call(globalThis.crypto, arr);
  };
  try {
    const res = await (
      await import("../app/api/upload/route.ts")
    ).PUT(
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

/** 建文件夹并放入子文件 */
async function makeFolder(name: string, childName: string, childContent: string) {
  const res = await (
    await import("../app/api/files/route.ts")
  ).POST(
    new Request("http://localhost/api/files", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, parentId: null, isFolder: true }),
    }),
  );
  assert.equal(res.status, 201, `建目录失败: ${res.status} ${await res.clone().text()}`);
  const folderId = ((await res.json()) as { id: string }).id;

  const childId = await upload(childName, childContent);
  sqlite
    .prepare("UPDATE files SET parent_id = ? WHERE id = ?")
    .run(folderId, childId);
  return { folderId, childId };
}

function davRequest(pathname: string, method: "GET" | "HEAD" = "GET") {
  const auth = "Basic " + Buffer.from(`${EMAIL_Q}:${PASSWORD}`).toString("base64");
  return handleWebDAV(
    new Request(`http://localhost/api/webdav/${pathname}`, {
      method,
      headers: { authorization: auth },
    }),
    state.env,
  );
}

// =====================================================================
// A. 纯逻辑
// =====================================================================

test("A1 utcDayKey：按 UTC 日切分，与 B2 配额重置时刻对齐", () => {
  assert.equal(utcDayKey(new Date("2026-12-26T00:00:00.000Z")), "2026-12-26");
  assert.equal(utcDayKey(new Date("2026-12-26T23:59:59.999Z")), "2026-12-26");
  // 跨 UTC 零点即换日（本地时区无关）
  assert.equal(utcDayKey(new Date("2026-12-27T00:00:00.000Z")), "2026-12-27");
  // 本地时间 2026-12-26 07:00（UTC+8）= UTC 2026-12-25 23:00 → 仍属前一个 UTC 日
  assert.equal(utcDayKey(new Date("2026-12-26T07:00:00.000+08:00")), "2026-12-25");
  // 本地时间 2026-12-26 08:00（UTC+8）= UTC 2026-12-26 00:00 → 正好进位
  assert.equal(utcDayKey(new Date("2026-12-26T08:00:00.000+08:00")), "2026-12-26");
});

test("A2 secondsUntilUtcMidnight：返回 1..86400 的秒数", () => {
  const s = secondsUntilUtcMidnight(new Date("2026-12-26T12:00:00.000Z"));
  assert.ok(s > 0 && s <= 86400, `秒数必须落在 (0, 86400]，实际 ${s}`);
  assert.equal(s, 43200);
  // 刚过零点 → 接近一整天
  const s2 = secondsUntilUtcMidnight(new Date("2026-12-26T00:00:01.000Z"));
  assert.ok(s2 > 86390, `刚过零点应接近 86400，实际 ${s2}`);
});

test("A3 expectedDownloadBytes：整段 / 分段 / 后缀 / 非法 的字节数口径", () => {
  assert.equal(expectedDownloadBytes(null, 100), 100, "无 Range → 整段");
  assert.equal(expectedDownloadBytes("bytes=0-9", 100), 10, "显式分段 → 段长");
  assert.equal(expectedDownloadBytes("bytes=90-", 100), 10, "开区间 → 到文件末尾");
  assert.equal(expectedDownloadBytes("bytes=-20", 100), 20, "后缀区间 → 最后 N 字节");
  assert.equal(expectedDownloadBytes("bytes=0-9", 0), 0, "总长未知 → 0（不计入）");
  assert.equal(expectedDownloadBytes("bytes=200-300", 100), 100, "越界 → 保守按整段，随后 416 会归还");
  assert.equal(expectedDownloadBytes("bytes=abc", 100), 100, "非法 Range → 整段");
});

test("A4 readDownloadQuota：null = 不限，数字 = 限额", async () => {
  const { getDb } = await import("../lib/db.ts");
  const db = getDb(state.env);
  assert.equal(await readDownloadQuota(db, USER_Q), 100);
  assert.equal(await readDownloadQuota(db, USER_FREE), null, "NULL 必须读成「不限」");
  assert.equal(await readDownloadQuota(db, "no-such-user"), null);
});

test("A5 主管理员豁免：即使配了额度也不计费、不写库", async () => {
  const { getDb } = await import("../lib/db.ts");
  const db = getDb(state.env);
  const r = await reserveDownloadQuota(db, USER_MAIN, MAIN_ADMIN_EMAIL, 999);
  assert.equal(r.ok, true, "主管理员必须豁免");
  assert.equal(usageRows(USER_MAIN), 0, "豁免不得写任何用量行");
});

test("A6 不限额用户零写入：走默认路径不产生任何数据库变更", async () => {
  const { getDb } = await import("../lib/db.ts");
  const db = getDb(state.env);
  const r = await reserveDownloadQuota(db, USER_FREE, EMAIL_FREE, 123456);
  assert.equal(r.ok, true);
  assert.equal(usageRows(USER_FREE), 0, "不限额用户不得产生用量行（存量行为零变化）");
});

// =====================================================================
// B. 集成：5 个下载出口
// =====================================================================

test("B1 中转下载：成功下载计入当日用量", async () => {
  resetUsage(USER_Q);
  const id = await upload("b1.txt", LINE); // 20 字节
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(usageOf(USER_Q), 20, "成功下载必须计入 20 字节");
});

test("B2 超限拒绝：429 且被拒不扣费（用量保持不变）", async () => {
  resetUsage(USER_Q);
  const a = await upload("b2a.txt", CONTENT_60); // 60
  const b = await upload("b2b.txt", CONTENT_60); // 60
  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${a}?proxy=1`),
    { params: { id: a } },
  );
  assert.equal(first.status, 200);
  assert.equal(usageOf(USER_Q), 60);

  const second = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${b}?proxy=1`),
    { params: { id: b } },
  );
  assert.equal(second.status, 429, "超出每日配额必须 429");
  const body = (await second.json()) as any;
  assert.equal(body.error, "download_quota_exceeded");
  assert.equal(body.quota, 100);
  assert.ok(second.headers.get("retry-after"), "必须带 Retry-After");
  assert.equal(usageOf(USER_Q), 60, "被拒绝的请求不得扣费");
});

test("B3 直传（302）同样计费：按文件大小估算，签发前就扣", async () => {
  resetUsage(USER_Q);
  const id = await upload("b3.txt", LINE);
  const res = await downloadRoute.GET(new Request(`http://localhost/api/download/${id}`), {
    params: { id },
  });
  assert.equal(res.status, 302, "直传仍应签发预签名 URL");
  assert.equal(usageOf(USER_Q), 20, "直传也必须计入（否则可无限绕过限额）");
});

test("B4 分段下载：各段互不重叠，总计入量等于文件大小（不重复计费）", async () => {
  resetUsage(USER_Q);
  const id = await upload("b4.txt", CONTENT_60); // 60 字节

  const seg1 = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-29" },
    }),
    { params: { id } },
  );
  assert.equal(seg1.status, 206);
  assert.equal(usageOf(USER_Q), 30, "第一段计 30 字节");

  const seg2 = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=30-59" },
    }),
    { params: { id } },
  );
  assert.equal(seg2.status, 206);
  assert.equal(usageOf(USER_Q), 60, "两段合计 = 文件大小，不得重复计费");
});

test("B5 分享下载：按分享所有者计费（访客没有账号）", async () => {
  resetUsage(USER_Q);
  const id = await upload("b5.txt", LINE);
  const token = "share-token-b5";
  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, download_count, created_at)
       VALUES ('share-b5', ?, ?, ?, 0, ?)`,
    )
    .run(id, USER_Q, token, Date.now());

  const res = await shareDownloadRoute.GET(
    new Request(`http://localhost/api/s/${token}/download`),
    { params: { token } },
  );
  assert.equal(res.status, 200);
  assert.equal(usageOf(USER_Q), 20, "分享流量必须记在所有者头上");
});

test("B6 开放 API：按令牌所有者计费", async () => {
  resetUsage(USER_Q);
  const id = await upload("b6.txt", LINE);
  const res = await openDownloadRoute.GET(
    new Request(`http://localhost/api/open/download/${id}`, {
      headers: { authorization: `Bearer ${TOKEN_Q}` },
    }),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(usageOf(USER_Q), 20, "开放 API 的流量必须记在令牌所有者头上");
});

test("B7 文件夹打包：超限时 429，且一个字节都没从 B2 取", async () => {
  resetUsage(USER_Q);
  // 两个 60 字节的子文件 = 120 > 配额 100
  const { folderId } = await makeFolder("b7dir", "b7child1.txt", CONTENT_60);
  const child2 = await upload("b7child2.txt", CONTENT_60);
  sqlite.prepare("UPDATE files SET parent_id = ? WHERE id = ?").run(folderId, child2);
  const before = s3.requests.filter((r) => r.method === "GET").length;

  const res = await folderDownloadRoute.GET(
    new Request(`http://localhost/api/download/folder/${folderId}`),
    { params: { id: folderId } },
  );
  assert.equal(res.status, 429, "整包超过配额必须 429");
  const after = s3.requests.filter((r) => r.method === "GET").length;
  assert.equal(after, before, "被拒绝的整包下载不得先去 B2 拉数据");
  assert.equal(usageOf(USER_Q), 0, "被拒绝不得扣费");
});

test("B8 WebDAV：GET 超限 429；HEAD 不消耗额度", async () => {
  resetUsage(USER_Q);
  const id = await upload("b8.txt", CONTENT_60);
  const name = "b8.txt";
  sqlite.prepare("UPDATE files SET name = ? WHERE id = ?").run(name, id);

  // HEAD：只取头，不消耗额度
  const head = await davRequest(name, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(usageOf(USER_Q), 0, "HEAD 不得消耗下载额度");

  // GET：60 字节，配额 100 → 放行
  const get1 = await davRequest(name);
  assert.equal(get1.status, 200);
  assert.equal(usageOf(USER_Q), 60);

  // 再下一次 60 → 超限
  const get2 = await davRequest(name);
  assert.equal(get2.status, 429, "WebDAV 超限必须 429");
  assert.equal(usageOf(USER_Q), 60, "被拒不得扣费");
});

test("B9 上游 403（配额触顶）时归还预扣额度：一个字节都没传出去", async () => {
  resetUsage(USER_Q);
  const id = await upload("b9.txt", CONTENT_60);
  s3.failGet = { status: 403, body: "cap exceeded" };
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );
    assert.ok(res.status >= 500, `上游拒绝必须映射成 5xx，实际 ${res.status}`);
  } finally {
    s3.failGet = null;
  }
  assert.equal(usageOf(USER_Q), 0, "上游失败没有传输任何字节，额度必须归还");
});

test("B10 并发：两个请求抢同一份额度，只能放行一个", async () => {
  resetUsage(USER_Q);
  const a = await upload("b10a.txt", CONTENT_60);
  const b = await upload("b10b.txt", CONTENT_60);

  const [r1, r2] = await Promise.all([
    downloadRoute.GET(new Request(`http://localhost/api/download/${a}?proxy=1`), {
      params: { id: a },
    }),
    downloadRoute.GET(new Request(`http://localhost/api/download/${b}?proxy=1`), {
      params: { id: b },
    }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 429], `并发下必须恰好放行一个，实际 ${statuses}`);
  assert.equal(usageOf(USER_Q), 60, "放行的那次计入 60 字节，被拒的不计");
});

test("B11 存量账号（不限额）行为完全不变：不写库、正常下载", async () => {
  state.session = { user: { id: USER_FREE, email: EMAIL_FREE, name: "不限用户", role: "user", permissions: "[]" } };
  try {
    const id = await upload("b11.txt", CONTENT_60, USER_FREE, EMAIL_FREE);
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );
    assert.equal(res.status, 200, "不限额账号下载必须照常成功");
    assert.equal(usageRows(USER_FREE), 0, "不限额账号不得产生用量行");
  } finally {
    state.session = { user: { id: USER_Q, email: EMAIL_Q, name: "配额用户", role: "user", permissions: "[]" } };
  }
});

test("B12 后台接口：设置每日下载配额 + 列表返回当日用量", async () => {
  // 只读权限的管理员不能改配额
  const denied = await adminUserRoute.POST(
    new Request("http://localhost/api/admin/users/x", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "set_download_quota", downloadQuotaBytes: 1 }),
    }),
    { params: { id: USER_FREE } },
  );
  assert.ok(denied.status === 401 || denied.status === 403, `未授权必须拒绝，实际 ${denied.status}`);

  // 主管理员身份下设置配额
  state.session = {
    user: {
      id: USER_MAIN,
      email: MAIN_ADMIN_EMAIL,
      name: "主管理员",
      role: "admin",
      permissions: "[]",
    },
  };
  try {
    const ok = await adminUserRoute.POST(
      new Request(`http://localhost/api/admin/users/${USER_FREE}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_download_quota", downloadQuotaBytes: 2048 }),
      }),
      { params: { id: USER_FREE } },
    );
    assert.equal(ok.status, 200, `设置下载配额失败: ${await ok.clone().text()}`);
    const body = (await ok.json()) as any;
    assert.equal(body.downloadQuotaBytes, 2048);

    // 列表里必须能看到配额与当日用量
    const list = await adminUsersRoute.GET();
    assert.equal(list.status, 200);
    const data = (await list.json()) as any;
    const row = data.users.find((u: any) => u.id === USER_FREE);
    assert.ok(row, "列表必须包含该用户");
    assert.equal(row.downloadQuotaBytes, 2048);
    assert.equal(typeof row.downloadUsedToday, "number");
    assert.equal(row.downloadUsageDay, utcDayKey());

    // 主管理员受保护：不能给主管理员改下载配额
    const prot = await adminUserRoute.POST(
      new Request(`http://localhost/api/admin/users/${USER_MAIN}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set_download_quota", downloadQuotaBytes: 1 }),
      }),
      { params: { id: USER_MAIN } },
    );
    assert.equal(prot.status, 403, "主管理员必须受保护");
  } finally {
    state.session = { user: { id: USER_Q, email: EMAIL_Q, name: "配额用户", role: "user", permissions: "[]" } };
  }
});

// =====================================================================
// C. 静态护栏：所有下载出口都必须接入配额
// =====================================================================

test("C1 护栏：5 个下载出口都必须接入每日下载配额", async () => {
  const fs = await import("node:fs");
  const targets = [
    "app/api/download/[id]/route.ts",
    "app/api/download/folder/[id]/route.ts",
    "app/api/s/[token]/download/route.ts",
    "app/api/open/download/[id]/route.ts",
    "lib/webdav/handler.ts",
  ];
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(here, "..", rel), "utf8");
    assert.ok(
      src.includes("reserveDownloadQuota"),
      `${rel} 必须接入 reserveDownloadQuota（新增下载出口时容易漏掉配额）`,
    );
  }
});

test("C2 护栏：迁移与 schema 必须包含下载配额表与列", async () => {
  const fs = await import("node:fs");
  const schema = fs.readFileSync(path.join(here, "..", "drizzle", "schema.ts"), "utf8");
  assert.ok(schema.includes("download_quota_usage"), "schema 必须定义 download_quota_usage");
  assert.ok(schema.includes("download_quota_bytes"), "users 表必须有 download_quota_bytes 列");

  // 迁移里必须有该表与该列
  const migDir = path.join(here, "..", "drizzle", "migrations");
  const sqls = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith(".sql"))
    .map((f) => fs.readFileSync(path.join(migDir, f), "utf8"))
    .join("\n");
  assert.ok(sqls.includes("CREATE TABLE `download_quota_usage`"), "迁移必须建表");
  assert.ok(
    sqls.includes("ADD `download_quota_bytes`"),
    "迁移必须给 users 加列（且可空 —— 存量账号默认不限）",
  );
});
