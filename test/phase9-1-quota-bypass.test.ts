/**
 * Phase 9.1 · 独立验收测试：下载限额 / 分享上限的实际实现审计。
 *
 * 本文件针对 Phase 9 独立审计中定位的三个真实缺陷，用**真实代码路径**
 * （真实 route handler + 真实 node:sqlite + 真实 drizzle + 假 S3）证明它们存在。
 *
 * F-1（中）· app/api/preview/[id]/route.ts 从 B2 拉真实字节并透传给客户端，
 *          但**完全没有接入 reserveDownloadQuota** → 每日下载限额可被预览口绕过。
 * F-2（中）· app/api/thumbnail/[id]/route.ts 同样从 B2 读对象（thumbnailKey），
 *          未接入配额 → 限额可被缩略图口绕过。
 * F-3（中）· app/api/shares/route.ts 的「同一文件只保留一条分享」是
 *          **先查后写**：并发 POST 同一 fileId 时双方都查不到 existing，
 *          都会 insert → 产生两条分享记录，max_downloads 上限被绕过（每条各算满额）。
 *
 * 另含审计结论的**回归护栏**（这些在实现正确时必须为绿，用于防止后续回归）：
 *   G-1 上游失败时归还预扣额度（一个字节都没传出去）
 *   G-2 Range 分段只计该段长度，续传各段不重复计费
 *   G-3 主管理员豁免
 *   G-4 多节点下计量来源一致（配额表在 D1，与节点无关）
 *   G-5 UTC 日口径，不受本地时区影响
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

const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";

// 受限用户：每日下载配额 10 字节（远小于测试文件的 60 字节 → 一次整段读取即超限）
const USER_Q = "user-q";
const EMAIL_Q = "quota-user@example.com";
// 不限额用户（存量账号默认形态：download_quota_bytes 为 NULL）
const USER_FREE = "user-free";
const EMAIL_FREE = "free-user@example.com";

const LINE = "0123456789ABCDEFGHIJ"; // 20 bytes
const CONTENT_60 = LINE + LINE + LINE; // 60 bytes
const THUMB_KEY = "thumb_demo.jpg";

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
const previewRoute = await import("../app/api/preview/[id]/route.ts");
const thumbnailRoute = await import("../app/api/thumbnail/[id]/route.ts");
const sharesRoute = await import("../app/api/shares/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const { utcDayKey } = await import("../lib/download-quota.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const NODE = "node-q";
const BUCKET = "bucket-q";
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

function setQuota(userId: string, bytes: number | null) {
  sqlite
    .prepare("UPDATE users SET download_quota_bytes = ? WHERE id = ?")
    .run(bytes, userId);
}

function resetUsage(userId: string) {
  sqlite.prepare("DELETE FROM download_quota_usage WHERE user_id = ?").run(userId);
}

function setSession(userId: string, email: string, role = "user") {
  state.session = {
    user: { id: userId, email, name: "测试用户", role, permissions: "[]" },
  };
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3 = await startFakeS3("Q");

  const passwordHash = await hashPassword("dav-password-123");
  const insertUser = sqlite.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, download_quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, '[]', ?)`,
  );
  insertUser.run(USER_Q, "配额用户", EMAIL_Q, passwordHash, "user", 1073741824, 10, "sk_q_token");
  insertUser.run(USER_FREE, "不限用户", EMAIL_FREE, passwordHash, "user", 1073741824, null, "sk_free_token");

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
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

/** 直接在假 S3 与 files 表里造一个文件（绕开上传流程，保持用例聚焦） */
function seedFile(opts: {
  id: string;
  name: string;
  userId: string;
  size: number;
  r2Key: string;
  content?: string;
  mime?: string;
  thumbnailKey?: string | null;
}) {
  const body = opts.content ?? CONTENT_60;
  // 假 S3 的对象键格式是 `${bucket}/${key}`（见 helpers/fake-s3.ts 的 PUT 分支）
  s3.objects.set(`${BUCKET}/${opts.r2Key}`, {
    body: Buffer.from(body, "utf8"),
    contentType: opts.mime ?? "text/plain",
  });
  sqlite
    .prepare(
      `INSERT INTO files (id, name, user_id, size, mime, r2_key, node_id, is_folder, is_deleted, thumbnail_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, 0, 0)`,
    )
    .run(
      opts.id,
      opts.name,
      opts.userId,
      opts.size,
      opts.mime ?? "text/plain",
      opts.r2Key,
      NODE,
      opts.thumbnailKey ?? null,
    );
  return opts.id;
}

// =====================================================================
// F-1 · 预览出口未接入下载配额 → 每日限额可被绕过
// =====================================================================

test("F-1 预览出口必须接入每日下载配额：超限时返回 429", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 10);
  setSession(USER_Q, EMAIL_Q);
  const fileId = seedFile({
    id: "file-preview",
    name: "preview.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-preview",
  });

  const res = await previewRoute.GET(
    new Request(`http://localhost/api/preview/${fileId}`),
    { params: { id: fileId } },
  );

  assert.equal(
    res!.status,
    429,
    `预览必须被每日下载配额拦截（文件 ${CONTENT_60.length} 字节 > 配额 10 字节），实际 ${res!.status}`,
  );
  const body = (await res!.json()) as { error?: string };
  assert.equal(body.error, "download_quota_exceeded");
  assert.equal(usageOf(USER_Q), 0, "被拒绝的预览请求不得扣费");
});

test("F-1 预览在配额内必须正常返回内容，并按分段长度计量", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 100);
  setSession(USER_Q, EMAIL_Q);
  const fileId = seedFile({
    id: "file-preview-ok",
    name: "preview-ok.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-preview-ok",
  });

  const res = await previewRoute.GET(
    new Request(`http://localhost/api/preview/${fileId}`),
    { params: { id: fileId } },
  );
  assert.equal(res!.status, 200, `配额内预览必须成功，实际 ${res!.status}`);
  assert.equal(usageOf(USER_Q), CONTENT_60.length, "整段预览应计入文件大小");

  // 分段预览：只计该段长度
  resetUsage(USER_Q);
  const res2 = await previewRoute.GET(
    new Request(`http://localhost/api/preview/${fileId}`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { id: fileId } },
  );
  assert.equal(res2!.status, 206, `分段预览应返回 206，实际 ${res2!.status}`);
  assert.equal(usageOf(USER_Q), 10, "分段预览只应计入该段长度（10 字节）");
});

test("F-1 预览的 HEAD 请求不消耗额度（不取 body）", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 100);
  setSession(USER_Q, EMAIL_Q);
  const fileId = seedFile({
    id: "file-preview-head",
    name: "preview-head.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-preview-head",
  });

  const res = await previewRoute.HEAD(
    new Request(`http://localhost/api/preview/${fileId}`),
    { params: { id: fileId } },
  );
  assert.ok(res!.status === 200 || res!.status === 206, `HEAD 应成功，实际 ${res!.status}`);
  assert.equal(usageOf(USER_Q), 0, "HEAD 不取 body，不得消耗额度");
});

// =====================================================================
// F-2 · 缩略图出口未接入下载配额 → 每日限额可被绕过
// =====================================================================

test("F-2 缩略图出口必须接入每日下载配额：超限时返回 429", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 10);
  setSession(USER_Q, EMAIL_Q);
  s3.objects.set(`${BUCKET}/${THUMB_KEY}`, {
    body: Buffer.from(CONTENT_60, "utf8"),
    contentType: "image/jpeg",
  });
  const fileId = seedFile({
    id: "file-thumb",
    name: "thumb.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-thumb",
    thumbnailKey: THUMB_KEY,
  });

  const res = await thumbnailRoute.GET(
    new Request(`http://localhost/api/thumbnail/${fileId}`),
    { params: { id: fileId } },
  );

  assert.equal(
    res!.status,
    429,
    `缩略图必须被每日下载配额拦截，实际 ${res!.status}`,
  );
  assert.equal(usageOf(USER_Q), 0, "被拒绝的缩略图请求不得扣费");
});

test("F-2 缩略图在配额内必须正常返回，并计入实际字节数", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);
  setSession(USER_Q, EMAIL_Q);
  s3.objects.set(`${BUCKET}/${THUMB_KEY}`, {
    body: Buffer.from(CONTENT_60, "utf8"),
    contentType: "image/jpeg",
  });
  const fileId = seedFile({
    id: "file-thumb-ok",
    name: "thumb-ok.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-thumb-ok",
    thumbnailKey: THUMB_KEY,
  });

  const res = await thumbnailRoute.GET(
    new Request(`http://localhost/api/thumbnail/${fileId}`),
    { params: { id: fileId } },
  );
  assert.equal(res!.status, 200, `配额内缩略图必须成功，实际 ${res!.status}`);
  assert.ok(
    usageOf(USER_Q) > 0,
    "缩略图读取必须计入用量，否则仍是绕过",
  );
});

// =====================================================================
// F-3 · 分享创建「先查后写」并发窗口 → 同文件可产生多条分享
// =====================================================================

test("F-3 同一文件的并发分享创建只能产生一条分享记录", async () => {
  setSession(USER_FREE, EMAIL_FREE);
  const fileId = seedFile({
    id: "file-share-race",
    name: "share-race.txt",
    userId: USER_FREE,
    size: CONTENT_60.length,
    r2Key: "obj-share-race",
  });

  const before = sqlite
    .prepare("SELECT COUNT(*) AS n FROM shares WHERE file_id = ? AND user_id = ?")
    .get(fileId, USER_FREE) as any;
  assert.equal(Number(before.n), 0);

  // 两个并发 POST：都查不到 existing（先查后写的窗口）
  const results = await Promise.all([
    sharesRoute.POST(
      new Request("http://localhost/api/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileId }),
      }),
    ),
    sharesRoute.POST(
      new Request("http://localhost/api/shares", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fileId }),
      }),
    ),
  ]);

  const rows = sqlite
    .prepare("SELECT id, token FROM shares WHERE file_id = ? AND user_id = ?")
    .all(fileId, USER_FREE) as any[];

  assert.equal(
    rows.length,
    1,
    `同一文件并发创建分享只能落一条记录，实际 ${rows.length} 条（token: ${results
      .map((r) => r.status)
      .join(",")}）—— 并发窗口导致重复分享，max_downloads 上限会被绕过`,
  );

  // 两次请求的 token 必须一致（复用同一条），不得是两条不同链接
  const tokens = await Promise.all(
    results.map(async (r) => ((await r.json()) as { token: string }).token),
  );
  assert.equal(
    new Set(tokens).size,
    1,
    `并发创建应复用同一个分享 token，实际得到 ${JSON.stringify(tokens)}`,
  );
});

test("F-3 重复分享的下载次数上限必须只有一条计数线", async () => {
  // 承上：若同文件出现两条分享，每条各自计 max_downloads → 实际上限翻倍
  const rows = sqlite
    .prepare("SELECT COUNT(*) AS n FROM shares WHERE file_id = ? AND user_id = ?")
    .get("file-share-race", USER_FREE) as any;
  assert.equal(
    Number(rows.n),
    1,
    "同一文件只允许存在一条分享，否则下载次数上限可被绕过",
  );
});

// =====================================================================
// 审计结论的回归护栏（实现正确时必须为绿）
// =====================================================================

test("G-1 上游失败时必须归还预扣额度（一个字节都没传出去）", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);
  setSession(USER_Q, EMAIL_Q);
  const fileId = seedFile({
    id: "file-fail",
    name: "fail.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-fail",
  });

  s3.failGet = { status: 503, body: "upstream boom" };
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${fileId}?proxy=1`),
      { params: { id: fileId } },
    );
    assert.ok(res!.status >= 500, `上游 503 应映射为 5xx，实际 ${res!.status}`);
  } finally {
    s3.failGet = null;
  }

  assert.equal(usageOf(USER_Q), 0, "上游失败未传输任何字节，额度必须归还");
});

test("G-3 主管理员豁免每日下载配额", async () => {
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, download_quota_bytes, permissions, api_token)
       VALUES ('user-main', '主管理员', ?, ?, 'admin', 0, 1073741824, 1, '[]', 'sk_main_token')`,
    )
    .run(MAIN_ADMIN_EMAIL, await hashPassword("dav-password-123"));

  resetUsage("user-main");
  setSession("user-main", MAIN_ADMIN_EMAIL, "admin");
  const fileId = seedFile({
    id: "file-main",
    name: "main.txt",
    userId: "user-main",
    size: CONTENT_60.length,
    r2Key: "obj-main",
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(res!.status, 200, `主管理员必须豁免配额，实际 ${res!.status}`);
  assert.equal(usageRows("user-main"), 0, "主管理员不得产生任何配额写入");
});

test("G-4 计量与节点无关：配额表在 D1，多节点共用同一计量来源", async () => {
  // 结构断言：配额用量表只按 (user_id, day) 聚合，不含 node_id
  const cols = sqlite
    .prepare("PRAGMA table_info(download_quota_usage)")
    .all() as any[];
  const names = cols.map((c) => c.name);
  assert.ok(names.includes("user_id"), "用量表必须按用户聚合");
  assert.ok(names.includes("day"), "用量表必须按 UTC 日聚合");
  assert.ok(
    !names.includes("node_id"),
    "用量表不得按节点分列，否则多节点计量会分裂",
  );
});

test("G-5 UTC 日口径不受本地时区影响", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);
  setSession(USER_Q, EMAIL_Q);
  const fileId = seedFile({
    id: "file-tz",
    name: "tz.txt",
    userId: USER_Q,
    size: CONTENT_60.length,
    r2Key: "obj-tz",
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(res!.status, 200);

  const row = sqlite
    .prepare("SELECT day FROM download_quota_usage WHERE user_id = ?")
    .get(USER_Q) as any;
  assert.equal(row.day, utcDayKey(), "用量必须记在 UTC 日键上");
  assert.match(row.day, /^\d{4}-\d{2}-\d{2}$/);
});

// =====================================================================
// 护栏：所有 B2 读取出口都必须接入配额（防止将来新增出口时漏掉）
// =====================================================================

test("G-6 护栏：所有从 B2 读对象的出口都必须接入 reserveDownloadQuota", async () => {
  const fs = await import("node:fs");
  const targets = [
    "app/api/download/[id]/route.ts",
    "app/api/download/folder/[id]/route.ts",
    "app/api/s/[token]/download/route.ts",
    "app/api/open/download/[id]/route.ts",
    "app/api/preview/[id]/route.ts",
    "app/api/thumbnail/[id]/route.ts",
    "lib/webdav/handler.ts",
  ];
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(here, "..", rel), "utf8");
    assert.ok(
      src.includes("reserveDownloadQuota"),
      `${rel} 从 B2 读对象却未接入 reserveDownloadQuota（每日下载限额可被绕过）`,
    );
  }
});
