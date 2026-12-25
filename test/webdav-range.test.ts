/**
 * WebDAV Range 行为矩阵测试。
 *
 * 背景：2026-12-25 的独立审计确认 WebDAV 的 GET 路径**没有**服务端兜底裁剪，
 * 与主下载口 / 分享口 / 开放 API 口（都走 lib/download-response.ts 的
 * buildRangeAwareResponse）**口径不一致**。缺口已在分支
 * `fix/webdav-range-fallback` 上修复（未合并、未推送、未部署），
 * 本文件把修复后的**契约**固化下来，防止回退。
 *
 * 修复前后的行为对照（实测，证据见 WEBDAV_RANGE_AUDIT.md）：
 *   场景                       修复前            修复后
 *   越界 Range                 200 + 全量        416 + Content-Range: bytes 未知/总数
 *   上游忽略 Range（200 全量） 200 + 全量        206 + 裁剪出的那一段
 *   上游 200 全量但 body 截断  声明 72 实到 5    声明 10，读取时报错中断
 *   HEAD + 越界 Range          200 + 全量头      416 + Content-Range: bytes 未知/总数
 *
 * 覆盖矩阵（见 WEBDAV_RANGE_TEST_MATRIX.md）：
 *   M1 单段 Range（区间内）
 *   M2 多段 Range
 *   M3 非法 Range
 *   M4 越界 Range
 *   M5 空对象（0 字节）
 *   M6 上游返回长度异常（Content-Length 声称 > 实际）
 *   M7 上游不支持 Range（返回 200 全量）
 *   M8 If-Range + ETag 不匹配 → 412
 *   M9 If-Range + Last-Modified 不匹配 → 412
 *   M10 412 响应体为空且带当前 ETag / Last-Modified
 *   M11 HEAD 的状态码与 GET 一致
 *
 * 测试栈：真实 WebDAV handler + node:sqlite(D1) + 本地假 S3。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-dav";
const EMAIL = "dav@example.com";
const PASSWORD = "dav-password-123";
const NODE_ID = "node-dav";

const state: { env: any } = { env: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

const { handleWebDAV } = await import("../lib/webdav/handler.ts");
const { hashPassword } = await import("../lib/crypto.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const CONTENT = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const AUTH = "Basic " + Buffer.from(`${EMAIL}:${PASSWORD}`).toString("base64");

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  const here = path.dirname(fileURLToPath(import.meta.url));
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  s3 = await startFakeS3("dav");

  const passwordHash = await hashPassword(PASSWORD);
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'user', 0, ?, '[]', ?)`,
    )
    .run(USER_ID, "DAV 用户", EMAIL, passwordHash, 1024 * 1024 * 1024, "sk_dav_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES (?, ?, ?, 'us-west-004', ?, ?, ?, 1)`,
    )
    .run(NODE_ID, "DAV 节点", s3.url, "ak-dav", "sk-dav", "bucket-dav");

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "legacy-ak",
    B2_SECRET_ACCESS_KEY: "legacy-sk",
    B2_BUCKET_NAME: "legacy-bucket",
  };
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

/** 往假 S3 写对象并落库，返回文件名 */
function seedFile(name: string, content: string, lastModified?: Date) {
  const id = `davfile-${name}`;
  const key = `users/${USER_ID}/${id}/${name}`;
  s3.objects.set(`bucket-dav/${key}`, { body: Buffer.from(content), contentType: "text/plain", lastModified });
  sqlite
    .prepare(
      `INSERT INTO files (id, parent_id, user_id, name, is_folder, size, mime, r2_key, node_id, is_locked, is_deleted, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 0, ?, 'text/plain', ?, ?, 0, 0, ?, ?)`,
    )
    .run(id, USER_ID, name, Buffer.byteLength(content), key, NODE_ID, 1, 1);
  return name;
}

/** 发起一次 WebDAV GET / HEAD */
function davGet(name: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") {
  return handleWebDAV(
    new Request(`http://localhost/api/webdav/${name}`, {
      method,
      headers: { authorization: AUTH, ...headers },
    }),
    state.env,
  );
}

// =====================================================================
// M1 – M11：修复后的契约
// =====================================================================

test("M1 单段 Range（区间内）：206 + Content-Range，内容逐字节正确", async () => {
  seedFile("m1.txt", CONTENT);
  const res = await davGet("m1.txt", { range: "bytes=10-19" });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 10-19/${CONTENT.length}`);
  assert.equal(res.headers.get("content-length"), "10");
  const body = await res.text();
  assert.equal(body, CONTENT.slice(10, 20));
});

test("M2 多段 Range：退回整段 200（多段无法拼接成完整文件，刻意不支持）", async () => {
  seedFile("m2.txt", CONTENT);
  const res = await davGet("m2.txt", { range: "bytes=0-9,20-29" });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body.length, CONTENT.length);
});

test("M3 非法 Range：退回整段 200（与其它出口口径一致）", async () => {
  seedFile("m3.txt", CONTENT);
  const res = await davGet("m3.txt", { range: "bytes=abc" });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.equal(body.length, CONTENT.length);
});

test("M4 越界 Range：合成 416 + `bytes */<total>`，不返回任何内容", async () => {
  seedFile("m4.txt", CONTENT);
  const res = await davGet("m4.txt", { range: `bytes=${CONTENT.length + 100}-` });
  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), `bytes */${CONTENT.length}`);
  assert.equal((await res.text()).length, 0);
});

test("M5 空对象（0 字节）：200 + 空 body", async () => {
  seedFile("m5.txt", "");
  const res = await davGet("m5.txt");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), "0");
  assert.equal((await res.text()).length, 0);
});

test("M6 上游返回长度异常（Content-Length 声称 > 实际）：读取必须报错中断，不能给半截", async () => {
  seedFile("m6.txt", CONTENT);
  // M6a：上游忽略 Range → 200 全量，但 body 只给 5 字节（Content-Length 仍声称 72）
  s3.ignoreRange = true;
  s3.truncateTo = 5;
  try {
    const res = await davGet("m6.txt", { range: "bytes=0-9" });
    assert.equal(res.headers.get("content-length"), "10", "裁剪后只声明请求的那一段长度");
    let failed = false;
    try {
      await res.arrayBuffer();
    } catch {
      failed = true;
    }
    assert.ok(failed, "上游 body 提前结束时必须报错中断，不能把半截内容当成完整分段");
  } finally {
    s3.ignoreRange = false;
    s3.truncateTo = null;
  }

  // M6b：上游给了 206，但 body 也提前结束
  seedFile("m6b.txt", CONTENT);
  s3.truncateTo = 5;
  try {
    const res = await davGet("m6b.txt", { range: "bytes=0-9" });
    let failed = false;
    try {
      await res.arrayBuffer();
    } catch {
      failed = true;
    }
    assert.ok(failed, "上游 206 的 body 提前结束时必须报错中断");
  } finally {
    s3.truncateTo = null;
  }
});

test("M7 上游不支持 Range（返回 200 全量）：服务端自己裁剪出请求的那一段", async () => {
  seedFile("m7.txt", CONTENT);
  s3.ignoreRange = true; // 复刻「上游忽略 Range → 200 全量」
  try {
    const res = await davGet("m7.txt", { range: "bytes=10-19" });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("content-range"), `bytes 10-19/${CONTENT.length}`);
    assert.equal(res.headers.get("content-length"), "10");
    const body = await res.text();
    assert.equal(body, CONTENT.slice(10, 20), "必须只给请求的那一段");
  } finally {
    s3.ignoreRange = false;
  }
});

test("M8 If-Range + ETag 不匹配 → 412，body 为空", async () => {
  seedFile("m8.txt", CONTENT);
  const res = await davGet("m8.txt", { range: "bytes=0-9", "if-range": '"stale-etag-0000"' });
  assert.equal(res.status, 412);
  assert.equal((await res.text()).length, 0, "412 响应体必须为空");
});

test("M9 If-Range + Last-Modified 不匹配 → 412，body 为空", async () => {
  // 对象 mtime 固定为 2026-06-01；用一个**更早**的日期做 If-Range → 条件不成立
  seedFile("m9.txt", CONTENT, new Date("2026-06-01T00:00:00.000Z"));
  const older = new Date("2026-05-01T00:00:00.000Z").toUTCString();
  const res = await davGet("m9.txt", { range: "bytes=0-9", "if-range": older });
  assert.equal(res.status, 412);
  assert.equal((await res.text()).length, 0);
});

test("M9b If-Range + Last-Modified **匹配** → 206（日期形式成立）", async () => {
  const mtime = new Date("2026-06-01T00:00:00.000Z");
  seedFile("m9b.txt", CONTENT, mtime);
  const res = await davGet("m9b.txt", { range: "bytes=0-9", "if-range": mtime.toUTCString() });
  assert.equal(res.status, 206);
  assert.equal(await res.text(), CONTENT.slice(0, 10));
});

test("M10 412 响应带当前 ETag / Last-Modified，供客户端重新下载", async () => {
  seedFile("m10.txt", CONTENT);
  const res = await davGet("m10.txt", { range: "bytes=0-9", "if-range": '"stale-etag-0000"' });
  assert.equal(res.status, 412);
  assert.ok(res.headers.get("etag"), "412 必须带当前 ETag");
  assert.ok(res.headers.get("last-modified"), "412 必须带当前 Last-Modified");
});

test("M11 HEAD 的状态码与 GET 一致（越界同样 416），且不下发 body", async () => {
  seedFile("m11.txt", CONTENT);
  const ok = await davGet("m11.txt", { range: "bytes=0-9" }, "HEAD");
  assert.equal(ok.status, 206);
  assert.equal(ok.headers.get("content-range"), `bytes 0-9/${CONTENT.length}`);
  assert.equal(ok.headers.get("content-length"), "10");

  const bad = await davGet("m11.txt", { range: `bytes=${CONTENT.length + 100}-` }, "HEAD");
  assert.equal(bad.status, 416, "HEAD 不得与 GET 的状态码口径不一致");
  assert.equal(bad.headers.get("content-range"), `bytes */${CONTENT.length}`);
});

test("M12 WebDAV 响应头口径：Accept-Ranges + Cache-Control: no-store，且**不带** Content-Disposition", async () => {
  seedFile("m12.txt", CONTENT);
  const res = await davGet("m12.txt", { range: "bytes=0-9" });
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(
    res.headers.get("content-disposition"),
    null,
    "WebDAV 不应带 Content-Disposition（部分客户端会把它当成要下载的附件）",
  );
});
