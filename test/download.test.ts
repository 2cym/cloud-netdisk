/**
 * 下载链路行为契约测试。
 *
 * 覆盖本次下载优化引入的关键语义，每条都对应真实用户可感知的行为：
 * - Range：分段请求返回 206 + Content-Range，越界返回 416；
 * - 断点续传：分段拼起来的内容与原文件**逐字节一致**（文件完整性）；
 * - 直传：鉴权通过后签发短时效预签名 URL，URL 只对该对象有效；
 * - 缓存：私有文件一律 private，任何共享缓存都不得留存；
 * - 权限：未登录 / 越权访问 / 过期分享 / 带密码未解锁，行为与优化前一致。
 *
 * 测试栈与多节点测试一致：真实 route handler + node:sqlite(D1) + 本地假 S3。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-dl";
const OTHER_USER_ID = "user-other";
const ADMIN_EMAIL = "cymcmx@outlook.com";

const state: { env: any } = { env: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

mock.module("@/lib/auth", {
  namedExports: {
    createAuth: () => ({
      auth: async () => ({
        user: {
          id: USER_ID,
          email: ADMIN_EMAIL,
          name: "下载测试用户",
          role: "admin",
          permissions: [],
        },
      }),
    }),
  },
});

const downloadRoute = await import("../app/api/download/[id]/route.ts");
const shareDownloadRoute = await import("../app/api/s/[token]/download/route.ts");
const previewRoute = await import("../app/api/preview/[id]/route.ts");
const openDownloadRoute = await import("../app/api/open/download/[id]/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const NODE_ID = "node-dl";
/** 固定内容，长度足以覆盖多段 Range 拼接 */
const CONTENT = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  const here = path.dirname(fileURLToPath(import.meta.url));
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  s3 = await startFakeS3("dl");

  const passwordHash = await hashPassword("dl-password-123");
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, '[]', ?)`,
    )
    .run(USER_ID, "下载用户", ADMIN_EMAIL, passwordHash, 1024 * 1024 * 1024, "sk_dl_token");
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'user', 0, ?, '[]', ?)`,
    )
    .run(OTHER_USER_ID, "别人", "other@example.com", passwordHash, 1024 * 1024 * 1024, "sk_other_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES (?, ?, ?, 'us-west-004', ?, ?, ?, 1)`,
    )
    .run(NODE_ID, "下载节点", s3.url, "ak-dl", "sk-dl", "bucket-dl");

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

/** 直接往假 S3 写一个对象并落库，返回文件 id */
function seedFile(name: string, content: string, userId = USER_ID) {
  const id = `file-${name}-${userId}`;
  const key = `users/${userId}/${id}/${name}`;
  s3.objects.set(`bucket-dl/${key}`, {
    body: Buffer.from(content),
    contentType: "text/plain",
  });
  sqlite
    .prepare(
      `INSERT INTO files (id, parent_id, user_id, name, is_folder, size, mime, r2_key, node_id, is_locked, is_deleted, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 0, ?, 'text/plain', ?, ?, 0, 0, ?, ?)`,
    )
    .run(id, userId, name, Buffer.byteLength(content), key, NODE_ID, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000));
  return { id, key };
}

// ---------------------------------------------------------------------------
// 独立 SigV4 校验器
//
// 刻意**不复用** aws4fetch 的实现：签名是本次唯一新增的安全敏感代码路径，
// 用被测库自己的实现去验证它，等于什么都没验证。
// 这里按 AWS SigV4 规范独立重算，签名不一致就说明预签名有问题。
// ---------------------------------------------------------------------------
function rfc3986(s: string) {
  return s.replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
function hmac(key: Buffer | string, data: string) {
  return crypto.createHmac("sha256", key).update(data).digest();
}
function sha256Hex(data: string) {
  return crypto.createHash("sha256").update(data).digest("hex");
}
function recomputeSigV4(url: string, secret: string, region: string, service: string) {
  const u = new URL(url);
  const amzDate = u.searchParams.get("X-Amz-Date") ?? "";
  const credential = u.searchParams.get("X-Amz-Credential") ?? "";
  const signedHeaders = u.searchParams.get("X-Amz-SignedHeaders") ?? "";
  const scope = credential.split("/").slice(1).join("/");

  let encodedPath = decodeURIComponent(u.pathname.replace(/\+/g, " "));
  encodedPath = encodeURIComponent(encodedPath).replace(/%2F/g, "/");
  encodedPath = rfc3986(encodedPath);

  // X-Amz-Signature 自身不参与签名（它就是签名结果）
  const params = [...u.searchParams.entries()]
    .filter(([k]) => k !== "X-Amz-Signature")
    .map(([k, v]) => [rfc3986(encodeURIComponent(k)), rfc3986(encodeURIComponent(v))])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalRequest = [
    "GET",
    encodedPath,
    params.map(([k, v]) => `${k}=${v}`).join("&"),
    `host:${u.host}\n`,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${secret}`, amzDate.slice(0, 8));
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  return crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");
}

test("Range 分段请求返回 206 与 Content-Range，且声明支持 bytes", async () => {
  const { id } = seedFile("range.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 206, "分段请求必须返回 206");
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(res.headers.get("content-range"), `bytes 0-9/${Buffer.byteLength(CONTENT)}`);
  assert.equal(res.headers.get("content-length"), "10");
  assert.equal(await res.text(), CONTENT.slice(0, 10));
});

test("Range 越界返回 416，并带上总长度", async () => {
  const { id } = seedFile("oor.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: `bytes=${Buffer.byteLength(CONTENT) + 100}-` },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), `bytes */${Buffer.byteLength(CONTENT)}`);
});

test("断点续传：分段拼接结果与原文件逐字节一致", async () => {
  const { id } = seedFile("resume.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  // 模拟中断后续传：先取前 20 字节，再从第 20 字节接着取
  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-19" },
    }),
    { params: { id } },
  );
  assert.equal(first.status, 206);
  const head = Buffer.from(await first.arrayBuffer());

  const second = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: `bytes=20-${total - 1}` },
    }),
    { params: { id } },
  );
  assert.equal(second.status, 206);
  const tail = Buffer.from(await second.arrayBuffer());

  const joined = Buffer.concat([head, tail]);
  assert.equal(joined.length, total, "拼接后的长度必须等于原文件长度");
  assert.equal(joined.toString("utf8"), CONTENT, "拼接后的内容必须与原文件完全一致");
});

test("私有文件的缓存策略：禁止共享缓存留存", async () => {
  const { id } = seedFile("cache.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );

  const cc = res.headers.get("cache-control") ?? "";
  assert.ok(cc.includes("private"), `Cache-Control 必须含 private，实际: ${cc}`);
  assert.ok(
    !cc.includes("public"),
    `私有文件不得出现 public，实际: ${cc}`,
  );
  assert.ok(cc.includes("no-store"), `Cache-Control 必须含 no-store，实际: ${cc}`);
});

test("直传模式：鉴权通过后签发短时效预签名 URL，且只对该对象有效", async () => {
  const { id, key } = seedFile("direct.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );

  assert.equal(res.status, 302, "直传模式应返回 302 重定向");
  const location = res.headers.get("location");
  assert.ok(location, "必须带 Location 头");
  assert.ok(location.includes(key), "签名 URL 必须指向该对象");

  const u = new URL(location);
  assert.equal(u.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(u.searchParams.get("X-Amz-SignedHeaders"), "host");
  const expires = Number(u.searchParams.get("X-Amz-Expires"));
  assert.ok(expires > 0 && expires <= 3600, `签名有效期必须短且可控，实际: ${expires}`);

  // 签名 URL 绝不能泄露 secret key
  assert.ok(!location.includes("sk-dl"), "签名 URL 不得包含 secret key");

  // 302 响应本身不得被缓存（它带凭证）
  const cc = res.headers.get("cache-control") ?? "";
  assert.ok(cc.includes("no-store"), "302 响应必须 no-store");
});

test("直传 URL 的签名可被 B2 接受（用假 S3 校验签名头存在）", async () => {
  const { id } = seedFile("signed.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  const location = res.headers.get("location")!;

  // 真实请求一次：假 S3 不校验签名，但会记录请求，
  // 用于确认 URL 结构（路径含桶名与 key）正确。
  const before = s3.requests.length;
  await fetch(location).catch(() => null);
  const hit = s3.requests.slice(before);
  assert.equal(hit.length, 1, "预签名 URL 应能直接命中 B2");
  assert.ok(hit[0].key.includes("signed.txt"), "应命中正确对象");
});

test("带 Range 的请求必须走中转（预签名 URL 不认未签名的 Range 头）", async () => {
  // 背景（真实 B2 实测）：预签名 URL 的签名头只有 host，
  // B2 对带 Range 但 Range 未参与签名的请求返回 200 全量内容，
  // 分段下载会退化成「重复下载整文件」。因此带 Range 必须中转。
  const { id } = seedFile("range-direct.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 206, "带 Range 必须直接返回 206，而不是重定向");
  assert.equal(res.headers.get("location"), null, "带 Range 时不得重定向到直传 URL");
  assert.equal(res.headers.get("content-range"), `bytes 0-9/${Buffer.byteLength(CONTENT)}`);
  assert.equal(await res.text(), CONTENT.slice(0, 10));
});

test("权限不被绕过：文件不属于当前用户时返回 404，不泄漏对象", async () => {
  const { id } = seedFile("other.txt", CONTENT, OTHER_USER_ID);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );

  assert.equal(res.status, 404, "越权访问必须 404");
  assert.equal(((await res.json()) as { error: string }).error, "not_found");
});

test("分享下载：过期分享返回 410，带密码未解锁返回 401", async () => {
  const { id } = seedFile("shared.txt", CONTENT);

  // 已过期的分享
  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-expired', ?, ?, 'tok-expired', NULL, ?, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000) - 3600, Math.floor(Date.now() / 1000));

  const expired = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-expired/download"),
    { params: { token: "tok-expired" } },
  );
  assert.equal(expired.status, 410);
  assert.equal(((await expired.json()) as { error: string }).error, "share_expired");

  // 带密码且未解锁
  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-locked', ?, ?, 'tok-locked', 'hashed', NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const locked = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-locked/download"),
    { params: { token: "tok-locked" } },
  );
  assert.equal(locked.status, 401);
  assert.equal(((await locked.json()) as { error: string }).error, "locked");
});

test("分享下载支持 Range，且分段请求不重复计数", async () => {
  const { id } = seedFile("share-range.txt", CONTENT);

  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-range', ?, ?, 'tok-range', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const countOf = () =>
    (sqlite.prepare("SELECT download_count FROM shares WHERE id = 'share-range'").get() as any)
      .download_count;

  // 第一段：从 0 开始，计一次
  const first = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-range/download", {
      headers: { range: "bytes=0-9" },
    }),
    { params: { token: "tok-range" } },
  );
  assert.equal(first.status, 206);
  assert.equal(await first.text(), CONTENT.slice(0, 10));
  assert.equal(countOf(), 1, "首个分段应计一次下载");

  // 续传段：从中间开始，不应再次计数
  const second = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-range/download", {
      headers: { range: "bytes=10-19" },
    }),
    { params: { token: "tok-range" } },
  );
  assert.equal(second.status, 206);
  assert.equal(countOf(), 1, "续传分段不应重复计数");
});

test("分享下载不签发预签名直传 URL（避免绕过分享的过期与密码校验）", async () => {
  const { id } = seedFile("share-nodirect.txt", CONTENT);

  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-nodirect', ?, ?, 'tok-nodirect', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const res = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-nodirect/download"),
    { params: { token: "tok-nodirect" } },
  );

  assert.equal(res.status, 200, "分享下载应直接返回内容");
  assert.equal(res.headers.get("location"), null, "分享下载不得重定向到直传 URL");
  assert.equal(res.headers.get("accept-ranges"), "bytes");
});

// ---------------------------------------------------------------------------
// 以下用例来自独立代码审查发现的缺陷，锁死对应行为。
// ---------------------------------------------------------------------------

test("直传 URL 的签名可被独立 SigV4 校验器验证（不依赖 aws4fetch 自身实现）", async () => {
  const { id } = seedFile("sigv4.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  const location = res.headers.get("location")!;
  const u = new URL(location);

  const expected = recomputeSigV4(location, "sk-dl", "us-west-004", "s3");
  assert.equal(
    u.searchParams.get("X-Amz-Signature"),
    expected,
    "预签名必须与独立 SigV4 重算结果一致",
  );

  // 有效期参数参与签名：改了它签名就不再成立
  const tampered = new URL(location);
  tampered.searchParams.set("X-Amz-Expires", "86400");
  assert.notEqual(
    recomputeSigV4(tampered.toString(), "sk-dl", "us-west-004", "s3"),
    u.searchParams.get("X-Amz-Signature"),
    "X-Amz-Expires 必须参与签名",
  );

  // secret 绝不能出现在 URL 里
  assert.ok(!location.includes("sk-dl"), "签名 URL 不得包含 secret key");
});

test("直传 URL 保住文件名与类型（否则中文名会被洗成 _，且文本会被内联渲染）", async () => {
  const { id } = seedFile("季度报告.pdf", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(res.status, 302);

  const u = new URL(res.headers.get("location")!);
  const disp = u.searchParams.get("response-content-disposition");
  assert.ok(disp, "直传必须让 B2 带上 Content-Disposition");
  assert.ok(
    disp.includes("filename*=UTF-8''"),
    `必须带 RFC 5987 文件名，实际: ${disp}`,
  );
  // 解码后应还原出原始中文名
  const star = /filename\*=UTF-8''([^;]+)/.exec(disp);
  assert.ok(star, `缺少 filename*，实际: ${disp}`);
  assert.equal(decodeURIComponent(star[1]), "季度报告.pdf");

  assert.ok(u.searchParams.get("response-content-type"), "直传必须带 Content-Type 覆盖");
  assert.ok(
    disp.startsWith("attachment;"),
    "下载必须强制 attachment，避免 text/html 被内联渲染",
  );
});

test("中转路径的 Range 必须参与签名（否则 B2 会忽略分段，退化成重复下载整文件）", async () => {
  const { id } = seedFile("signed-range.txt", CONTENT);

  await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { id } },
  );

  const hits = s3.requests.filter((r) => r.method === "GET" && r.key.includes("signed-range.txt"));
  assert.ok(hits.length > 0, "应当有请求打到对象");
  const last = hits[hits.length - 1];
  assert.ok(last.rangeRequested, "请求应带 Range 头");
  assert.ok(last.rangeHonored, "Range 必须参与签名，否则 B2 不分段");
});

test("上游忽略 Range（返回 200 全量）时，服务端自己裁剪出请求的那一段", async () => {
  const { id } = seedFile("ignored-range.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  // 模拟「B2 忽略 Range」的极端情况
  s3.ignoreRange = true;
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=10-19" },
      }),
      { params: { id } },
    );

    assert.equal(res.status, 206, "必须仍然返回 206");
    assert.equal(res.headers.get("content-range"), `bytes 10-19/${total}`);
    assert.equal(res.headers.get("content-length"), "10");
    const body = await res.text();
    assert.equal(body, CONTENT.slice(10, 20), "只能给请求的那一段，不能给整份文件");
  } finally {
    s3.ignoreRange = false;
  }
});

test("416 的总长度取自上游（B2 的权威值），而不是数据库里的记录", async () => {
  const { id } = seedFile("upstream-416.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: `bytes=${total + 10}-` },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), `bytes */${total}`);
});

test("分享下载计数：起点为 0 的请求计一次（大小写不敏感），续传段不再计数", async () => {
  const { id } = seedFile("share-count.txt", CONTENT);

  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-count', ?, ?, 'tok-count', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const countOf = () =>
    (sqlite.prepare("SELECT download_count FROM shares WHERE id = 'share-count'").get() as any)
      .download_count;

  // 大写单位：HTTP 的 range unit 大小写不敏感，同样算「开始一次新下载」
  const first = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-count/download", {
      headers: { range: "Bytes=0-9" },
    }),
    { params: { token: "tok-count" } },
  );
  assert.equal(first.status, 206);
  assert.equal(countOf(), 1, "起点为 0 的首个分段应计一次");

  // 续传段：起点不为 0，不应再计
  const second = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-count/download", {
      headers: { range: "bytes=10-19" },
    }),
    { params: { token: "tok-count" } },
  );
  assert.equal(second.status, 206);
  assert.equal(countOf(), 1, "续传分段不应重复计数");
});

test("总长度未知时不切片：宁可整段返回，也不给出错误的区间", async () => {
  // 上游既不给 content-length，数据库里的 size 也是 0 时，
  // 无法可靠裁剪。此时必须整段返回——切出一个错误区间会让客户端
  // 在续传时拼出损坏的文件。
  const { buildRangeAwareResponse } = await import("../lib/download-response.ts");

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(CONTENT));
      controller.close();
    },
  });
  const upstream = new Response(stream, { status: 200 });

  const res = await buildRangeAwareResponse(upstream, "bytes=0-9", 0, {
    name: "unknown-size.txt",
    mime: "text/plain",
  });

  assert.equal(res.status, 200, "长度未知时不应给出 206");
  assert.equal(res.headers.get("content-range"), null, "不应给出无依据的 Content-Range");
  assert.equal(await res.text(), CONTENT, "应当整段返回完整内容");
});

test("预签名 URL 的 query 里不得出现裸 '+'（SigV4 要求空格编码为 %20）", async () => {
  // URLSearchParams 用表单编码，空格会变成 "+"；
  // 而 SigV4 的 canonical query 按 RFC3986 计算（空格是 %20）。
  // 服务端若按 RFC3986 解码（"+" 是字面加号），就会算出不同的
  // canonical query → 403 SignatureDoesNotMatch → 直传全挂。
  const { id } = seedFile("space name.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(res.status, 302);

  const location = res.headers.get("location")!;
  const query = location.slice(location.indexOf("?") + 1);
  assert.ok(
    !query.includes("+"),
    `签名 URL 的 query 不得含裸 '+'，实际: ${query.slice(0, 200)}`,
  );
  // 空格必须以 %20 出现
  assert.ok(
    query.includes("%20"),
    `空格必须编码为 %20，实际: ${query.slice(0, 200)}`,
  );
});

test("预览：单段 Range 返回 206，多段 / 非法 Range 退回整段下载", async () => {
  const { id } = seedFile("preview.txt", CONTENT);

  const single = (await previewRoute.GET(
    new Request(`http://localhost/api/preview/${id}`, {
      headers: { range: "bytes=0-9" },
    }),
    { params: { id } },
  ))!;
  assert.equal(single.status, 206, "单段 Range 应返回 206");
  assert.equal(await single.text(), CONTENT.slice(0, 10));

  // 多段 Range：上游会返回 multipart/byteranges，而预览会用 DB 里的 mime
  // 覆盖 Content-Type，客户端拿到的是类型错误的多段响应 → 必须退回整段
  const multi = (await previewRoute.GET(
    new Request(`http://localhost/api/preview/${id}`, {
      headers: { range: "bytes=0-9,20-29" },
    }),
    { params: { id } },
  ))!;
  assert.equal(multi.status, 200, "多段 Range 应退回整段下载");
  assert.equal(await multi.text(), CONTENT);

  // 非法 Range：以前被上游忽略（降级成整段），现在必须同样降级而不是 502
  const bad = (await previewRoute.GET(
    new Request(`http://localhost/api/preview/${id}`, {
      headers: { range: "bytes=abc" },
    }),
    { params: { id } },
  ))!;
  assert.equal(bad.status, 200, "非法 Range 应退回整段下载，而不是 502");
  assert.equal(await bad.text(), CONTENT);
});

test("越界的分享下载请求不计入下载次数", async () => {
  const { id } = seedFile("share-416.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-416', ?, ?, 'tok-416', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const res = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-416/download", {
      headers: { range: `bytes=${total + 10}-` },
    }),
    { params: { token: "tok-416" } },
  );

  assert.equal(res.status, 416);
  const count = (sqlite
    .prepare("SELECT download_count FROM shares WHERE id = 'share-416'")
    .get() as any).download_count;
  assert.equal(count, 0, "越界请求不该被算作一次下载");
});

// ---------------------------------------------------------------------------
// 上游错误映射：对象不存在 ≠ 上游拒绝 / 故障
//
// 旧实现把上游任何非 2xx/206 一律映射成 404「文件不存在」。
// 于是 B2 因为每日配额触顶返回 403（AccessDenied: ... cap exceeded）时，
// 用户和运维看到的都是「文件没了」——文件其实好好的，只是额度用完，
// 排障方向被完全带偏。这里锁定新的映射契约。
// ---------------------------------------------------------------------------

/** 真实 B2 的配额触顶报文（实测原文） */
const CAP_EXCEEDED_XML =
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code>` +
  `<Message>Cannot download file, download bandwidth or transaction (Class B) cap exceeded. ` +
  `See the Caps & Alerts page to increase your cap.</Message></Error>`;

test("上游 403（配额触顶）返回 503 + upstream_denied，不能报成文件不存在", async () => {
  const { id } = seedFile("quota.txt", CONTENT);
  s3.failGet = { status: 403, body: CAP_EXCEEDED_XML };

  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );

    assert.equal(res.status, 503, "配额触顶是可重试的服务端状态，不该是 404");
    const body = (await res.json()) as {
      error: string;
      reason: string;
      upstreamStatus: number;
    };
    assert.equal(body.error, "upstream_denied");
    assert.equal(body.reason, "quota_cap_exceeded", "必须能区分配额触顶与其它 403");
    assert.equal(body.upstreamStatus, 403);
  } finally {
    s3.failGet = null;
  }
});

test("上游 5xx 返回 502 + upstream_unavailable；上游 404 仍是 object_missing", async () => {
  const { id } = seedFile("upstream-fail.txt", CONTENT);

  s3.failGet = { status: 503, body: "<Error><Code>InternalError</Code></Error>" };
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );
    assert.equal(res.status, 502, "上游 5xx 应回 502");
    assert.equal(((await res.json()) as { error: string }).error, "upstream_unavailable");
  } finally {
    s3.failGet = null;
  }

  s3.failGet = { status: 404, body: "<Error><Code>NoSuchKey</Code></Error>" };
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );
    assert.equal(res.status, 404, "对象确实不存在时仍应回 404");
    assert.equal(((await res.json()) as { error: string }).error, "object_missing");
  } finally {
    s3.failGet = null;
  }
});

test("上游错误响应不得泄露 bucket / key 等内部信息", async () => {
  const { id, key } = seedFile("leak.txt", CONTENT);
  s3.failGet = {
    status: 403,
    body: `${CAP_EXCEEDED_XML}<Resource>/bucket-dl/${key}</Resource>`,
  };

  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`),
      { params: { id } },
    );
    const text = await res.text();
    assert.ok(!text.includes("bucket-dl"), "响应体不得包含桶名");
    assert.ok(!text.includes(key), "响应体不得包含对象 key");
  } finally {
    s3.failGet = null;
  }
});

test("分享口与预览口与主下载口用同一套上游错误映射", async () => {
  const { id } = seedFile("shared-upstream.txt", CONTENT);
  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-upstream', ?, ?, 'tok-upstream', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  s3.failGet = { status: 403, body: CAP_EXCEEDED_XML };
  try {
    const share = await shareDownloadRoute.GET(
      new Request("http://localhost/s/tok-upstream/download"),
      { params: { token: "tok-upstream" } },
    );
    assert.equal(share.status, 503, "分享口配额触顶同样不能报文件不存在");
    assert.equal(((await share.json()) as { error: string }).error, "upstream_denied");

    const preview = (await previewRoute.GET(
      new Request(`http://localhost/api/preview/${id}`),
      { params: { id } },
    ))!;
    assert.equal(preview.status, 503, "预览口配额触顶同样不能报文件不存在");
    assert.equal(((await preview.json()) as { error: string }).error, "upstream_denied");
  } finally {
    s3.failGet = null;
  }
});

test("直传路径不受上游错误注入影响（直传不读取对象，错误由 B2 直接回给浏览器）", async () => {
  const { id } = seedFile("direct-quota.txt", CONTENT);
  s3.failGet = { status: 403, body: CAP_EXCEEDED_XML };

  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}`),
      { params: { id } },
    );
    assert.equal(res.status, 302, "直传仍然签发预签名 URL");
    assert.ok(res.headers.get("location"), "应带 Location");
  } finally {
    s3.failGet = null;
  }
});

// ---------------------------------------------------------------------------
// I-1：版本一致性 —— 转发上游 ETag + 支持 If-Range（不匹配 → 412）
//
// 旧行为：响应逐头白名单构造，ETag 被整个丢掉；全仓库没有 If-Range。
// 于是客户端即使按 HTTP 规范发 `If-Range: "<etag>"` 也无效（实测返回 200 全量），
// 文件在续传的两次请求之间被覆盖时，两个版本会被拼在一起——
// 长度正确、内容错误，属于**静默损坏**，用户拿到手才发现文件打不开。
//
// 这里锁死的新契约：
// 1. 中转路径透传上游 ETag（客户端因此拿得到可比对的版本标识）；
// 2. If-Range 与当前版本一致 → 照常返回分段；
// 3. If-Range 与当前版本不一致 → 412，且**一个字节都不回传**；
// 4. 没有 Range 时 If-Range 无意义，必须被忽略。
// ---------------------------------------------------------------------------

/** 假 S3 返回的 ETag 形态：对象内容的 MD5（与真实 B2 一致） */
function md5ETag(content: string | Buffer) {
  return `"${crypto.createHash("md5").update(content).digest("hex")}"`;
}

test("中转下载透传上游 ETag（客户端据此声明 If-Range）", async () => {
  const { id } = seedFile("etag.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );

  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("etag"),
    md5ETag(CONTENT),
    "必须把上游 ETag 透传给客户端，否则客户端无从声明 If-Range",
  );
});

test("If-Range 与当前 ETag 一致时照常返回分段", async () => {
  const { id } = seedFile("ifrange-match.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": md5ETag(CONTENT) },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 206, "条件成立时应正常返回分段");
  assert.equal(res.headers.get("content-range"), `bytes 10-19/${Buffer.byteLength(CONTENT)}`);
  assert.equal(await res.text(), CONTENT.slice(10, 20));
});

test("If-Range 与当前 ETag 不一致时返回 412，且一个字节都不回传", async () => {
  const { id } = seedFile("ifrange-mismatch.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": '"00000000000000000000000000000000"' },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 412, "版本已经变了，必须让客户端重新下载");
  assert.equal(await res.text(), "", "412 绝不能回传任何内容，否则会拼出损坏文件");
  assert.equal(
    res.headers.get("etag"),
    md5ETag(CONTENT),
    "412 必须带上当前 ETag，客户端据此知道该从头再来",
  );
});

test("If-Range 用弱 ETag 时永不成立（If-Range 是强比较）→ 412", async () => {
  const { id } = seedFile("ifrange-weak.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": `W/${md5ETag(CONTENT)}` },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 412, "弱标签永远不匹配");
  assert.equal(await res.text(), "");
});

test("If-Range 的日期形式：不早于 Last-Modified 成立，早于则 412", async () => {
  const { id } = seedFile("ifrange-date.txt", CONTENT);

  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  const lastModified = first.headers.get("last-modified");
  assert.ok(lastModified, "响应必须带 Last-Modified，客户端才有日期形式的条件可用");

  // 日期恰好等于 Last-Modified：按 RFC「不早于」→ 成立
  const ok = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": lastModified },
    }),
    { params: { id } },
  );
  assert.equal(ok.status, 206, "日期不早于 Last-Modified 时条件成立");
  assert.equal(await ok.text(), CONTENT.slice(10, 20));

  // 日期早于 Last-Modified → 条件不成立
  const older = new Date(Date.parse(lastModified) - 60_000).toUTCString();
  const stale = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": older },
    }),
    { params: { id } },
  );
  assert.equal(stale.status, 412, "早于 Last-Modified 说明客户端那份已经过期");
  assert.equal(await stale.text(), "");
});

test("If-Range 的值非法时按 RFC 忽略，不能误伤正常续传", async () => {
  const { id } = seedFile("ifrange-garbage.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": "not-a-validator" },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 206, "无法解析的条件应被忽略，而不是打成 412");
  assert.equal(await res.text(), CONTENT.slice(10, 20));
});

test("没有 Range 时 If-Range 无意义，必须被忽略（不误报 412）", async () => {
  const { id } = seedFile("ifrange-norange.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { "if-range": '"00000000000000000000000000000000"' },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 200, "没有 Range 就谈不上续传，If-Range 应被忽略");
  assert.equal(await res.text(), CONTENT);
});

test("上游 403 不能被 412 掩盖（错误分类优先于 If-Range 判定）", async () => {
  const { id } = seedFile("ifrange-quota.txt", CONTENT);
  s3.failGet = { status: 403, body: CAP_EXCEEDED_XML };

  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=10-19", "if-range": '"stale-etag"' },
      }),
      { params: { id } },
    );
    assert.equal(res.status, 503, "配额触顶必须报 503，不能报成 412");
    const body = (await res.json()) as { error: string; reason: string };
    assert.equal(body.error, "upstream_denied");
    assert.equal(body.reason, "quota_cap_exceeded");
  } finally {
    s3.failGet = null;
  }
});

test("分享口、预览口、开放 API 口执行同一套 If-Range 校验", async () => {
  const { id } = seedFile("ifrange-multi-endpoint.txt", CONTENT);

  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-ifrange', ?, ?, 'tok-ifrange', NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, Math.floor(Date.now() / 1000));

  const stale = { range: "bytes=10-19", "if-range": '"00000000000000000000000000000000"' };

  const share = await shareDownloadRoute.GET(
    new Request("http://localhost/s/tok-ifrange/download", { headers: stale }),
    { params: { token: "tok-ifrange" } },
  );
  assert.equal(share.status, 412, "分享口也要挡住过期续传");
  assert.equal(await share.text(), "");

  const preview = (await previewRoute.GET(
    new Request(`http://localhost/api/preview/${id}`, { headers: stale }),
    { params: { id } },
  ))!;
  assert.equal(preview.status, 412, "预览口也要挡住过期续传");
  assert.equal(await preview.text(), "");

  const open = await openDownloadRoute.GET(
    new Request(`http://localhost/api/open/download/${id}`, {
      headers: { ...stale, authorization: "Bearer sk_dl_token" },
    }),
    { params: { id } },
  );
  assert.equal(open.status, 412, "开放 API 口也要挡住过期续传");
  assert.equal(await open.text(), "");
});

test("预览口透传 ETag 与 Last-Modified（客户端据此做条件请求）", async () => {
  const { id } = seedFile("preview-etag.txt", CONTENT);

  const res = (await previewRoute.GET(
    new Request(`http://localhost/api/preview/${id}`),
    { params: { id } },
  ))!;

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("etag"), md5ETag(CONTENT));
  assert.ok(res.headers.get("last-modified"), "预览必须声明 Last-Modified");
});

// ---------------------------------------------------------------------------
// 版本信号的正确性：Last-Modified 必须来自**上游对象**，不能来自 DB
//
// 这是一条真实的数据完整性漏洞的回归锁：
//
// `Last-Modified` 是 If-Range **日期形式**的比较基准，因此它必须是
// 「对象内容一变就一定变」的那个信号。
//
// 数据库的 `files.updated_at` **不是**那个信号：它是「应用侧这一行记录的时间」。
// 在**秒传共享 key**（两行文件记录指向同一个 B2 对象）时，
// 覆盖写只会更新其中一行的 `updated_at`，另一行仍是旧值。
// 若拿它当比较基准 → 客户端拿到「条件成立」的放行 →
// 把**新内容的那一段追加到旧内容后面** → 长度对、内容错的静默损坏。
//
// 上游（B2）的 Last-Modified 是**对象真实的最后修改时间**，覆盖写必变，
// 才是正确的版本信号。
// ---------------------------------------------------------------------------

test("声明的 Last-Modified 必须是上游对象真实的 mtime，而不是 DB 的 updated_at", async () => {
  const { id, key } = seedFile("lm-source.txt", CONTENT);

  // 给对象一个明确的、区别于 DB 记录时间戳的 mtime
  const objectMtime = new Date("2026-03-04T05:06:07.000Z");
  s3.objects.set(`bucket-dl/${key}`, {
    body: Buffer.from(CONTENT),
    contentType: "text/plain",
    lastModified: objectMtime,
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );

  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("last-modified"),
    objectMtime.toUTCString(),
    "Last-Modified 必须是上游对象的 mtime；用 DB 的 updated_at 会在「秒传共享 key」时漏判版本变化",
  );
});

test("对象被覆盖（DB 记录未变）：日期形式的 If-Range 必须 412，不能放行分段", async () => {  const { id, key } = seedFile("lm-overwrite.txt", CONTENT);

  // 初始对象：mtime = T1
  const t1 = new Date("2026-03-04T05:06:07.000Z");
  s3.objects.set(`bucket-dl/${key}`, {
    body: Buffer.from(CONTENT),
    contentType: "text/plain",
    lastModified: t1,
  });

  // 客户端先下载，拿到当前版本标识
  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  const lastModified = first.headers.get("last-modified");
  assert.equal(lastModified, t1.toUTCString());
  await first.arrayBuffer();

  // 对象被**另一个写入路径**覆盖：内容变了、mtime 变了，
  // 但 files 记录的 updated_at **没变**（这正是秒传共享 key 的形态）
  s3.objects.set(`bucket-dl/${key}`, {
    body: Buffer.from("completely different content"),
    contentType: "text/plain",
    lastModified: new Date("2026-07-08T09:10:11.000Z"),
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19", "if-range": lastModified! },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 412, "对象已换版本，日期形式的续传必须被拒");
  assert.equal(await res.text(), "", "412 不得回传内容，否则会把新内容追加到旧内容后面");
});

test("带 If-Range 的多段 / 非法 Range 必须走中转做版本判定，不能走直传绕过检查", async () => {
  // `parseRangeHeader` 会把多段 / 非法 Range 都归一化成 null，
  // 它们原本会落到「直传 302 → B2」——那条路上应用侧拿不到当前 ETag，
  // If-Range 判定被完全绕过。带 If-Range 时必须改走中转。
  const { id } = seedFile("multi-ifrange.txt", CONTENT);
  const stale = '"00000000000000000000000000000000"';

  const multi = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`, {
      headers: { range: "bytes=0-9,20-29", "if-range": stale },
    }),
    { params: { id } },
  );
  assert.equal(multi.status, 412, "多段 Range + 过期 If-Range 必须被拒");
  assert.equal(multi.headers.get("location"), null, "不得重定向到直传 URL");
  assert.equal(await multi.text(), "", "412 不得回传内容");

  const invalid = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`, {
      headers: { range: "bytes=abc", "if-range": stale },
    }),
    { params: { id } },
  );
  assert.equal(invalid.status, 412, "非法 Range + 过期 If-Range 同样必须被拒");
  assert.equal(invalid.headers.get("location"), null);

  // 回归锁：**不带** If-Range 的多段 Range 仍走直传（multipart 交给 B2 处理）
  const plain = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`, {
      headers: { range: "bytes=0-9,20-29" },
    }),
    { params: { id } },
  );
  assert.equal(plain.status, 302, "不带 If-Range 的多段 Range 维持既有直传行为");
});

// ---------------------------------------------------------------------------
// I-3：假 S3 语义修正后锁死的行为
//
// 修正前的假 S3 有三处与真实 B2 不一致，会把错误期望写进用例：
//   1. 后缀区间 `bytes=-N` 被当成「开头 N 字节」（标准语义是**最后 N 字节**）；
//   2. 越界 Range 返回 416（真实 B2 返回 200 全量，416 必须由服务端合成）；
//   3. 不返回 ETag / Last-Modified，也不支持 response-content-* 覆盖。
// ---------------------------------------------------------------------------

test("后缀区间 bytes=-N 返回文件的最后 N 字节", async () => {
  const { id } = seedFile("suffix.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=-10" },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 206);
  assert.equal(
    res.headers.get("content-range"),
    `bytes ${total - 10}-${total - 1}/${total}`,
    "后缀区间必须是文件的最后 10 字节",
  );
  assert.equal(await res.text(), CONTENT.slice(-10));
});

test("越界 Range 由服务端合成 416（上游对越界返回 200 全量，不会给 416）", async () => {
  const { id } = seedFile("oor-synth.txt", CONTENT);
  const total = Buffer.byteLength(CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: `bytes=${total + 100}-` },
    }),
    { params: { id } },
  );

  assert.equal(res.status, 416, "必须由服务端合成 416，而不是把全量内容当分段回传");
  assert.equal(res.headers.get("content-range"), `bytes */${total}`);
  assert.equal(await res.text(), "", "416 不得回传内容");
});

test("直传 URL 的响应头覆盖参数端到端生效（B2 侧真的带上覆盖值）", async () => {
  const { id, key } = seedFile("override.txt", CONTENT);

  // 让对象自身的类型与 DB 里的 mime 不同：
  // 只有覆盖真的生效，客户端拿到的才是 DB 里的那个类型
  s3.objects.set(`bucket-dl/${key}`, {
    body: Buffer.from(CONTENT),
    contentType: "application/json",
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(res.status, 302);

  // 真的按这个 URL 去取一次，验证 B2 侧按 query 覆盖了响应头
  const upstream = await fetch(res.headers.get("location")!);
  assert.equal(upstream.status, 200);

  const disp = upstream.headers.get("content-disposition");
  assert.ok(disp, "B2 必须按 response-content-disposition 覆盖");
  assert.ok(disp.includes("filename*=UTF-8''"), `必须带 RFC 5987 文件名，实际: ${disp}`);
  assert.equal(
    upstream.headers.get("content-type"),
    "text/plain",
    "B2 必须按 response-content-type 覆盖成 DB 里的类型",
  );
});

test("直传 URL 必须带 response-cache-control=private, no-store（B2 侧真的带上 Cache-Control）", async () => {
  // R-02：B2 默认**不带** Cache-Control（2021-09-08 之后创建的桶），
  // 没有 Cache-Control 的响应会被 Cloudflare / 浏览器按启发式新鲜度缓存，
  // 私有文件可能被共享缓存留存。缓存控制必须由 B2 带（它才产生最终响应）。
  const { id } = seedFile("cache-control.txt", CONTENT);

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(res.status, 302);

  const location = res.headers.get("location")!;
  const signed = new URL(location);
  assert.equal(
    signed.searchParams.get("response-cache-control"),
    "private, no-store",
    "预签名 URL 必须带 response-cache-control 覆盖参数",
  );

  // 真的按这个 URL 去取一次，验证 B2 侧按 query 覆盖了 Cache-Control
  const upstream = await fetch(location);
  assert.equal(upstream.status, 200);
  assert.equal(
    upstream.headers.get("cache-control"),
    "private, no-store",
    "B2 必须按 response-cache-control 覆盖缓存策略",
  );
});

test("上游 body 提前结束时，分段必须报错中断（不能静默给出半截数据）", async () => {
  const { buildRangeResponseFromFullBody } = await import("../lib/download-response.ts");

  // 合成一个「Content-Length 声称 72、实际只有 5 字节」的上游
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("01234"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-length": String(Buffer.byteLength(CONTENT)) } },
  );

  const res = await buildRangeResponseFromFullBody(upstream, "bytes=10-19", 72, {
    name: "truncated.txt",
    mime: "text/plain",
  });
  assert.ok(res, "应当构造出分段响应");

  await assert.rejects(
    async () => {
      await res!.text();
    },
    /上游响应提前结束/,
    "上游 body 提前结束时必须报错，绝不能把半截分段当成完整分段",
  );
});

test("上游 body 提前结束（端到端）：客户端拿到的不是半截内容", async () => {
  const { id } = seedFile("truncated-e2e.txt", CONTENT);

  // 上游忽略 Range → 服务端自己裁剪；此时 body 提前结束必须中断
  s3.ignoreRange = true;
  s3.truncateTo = 5;
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=10-19" },
      }),
      { params: { id } },
    );
    assert.equal(res.status, 206);

    let failed = false;
    try {
      await res.text();
    } catch {
      failed = true;
    }
    assert.ok(failed, "上游 body 提前结束时必须报错中断，不能静默给出半截分段");
  } finally {
    s3.ignoreRange = false;
    s3.truncateTo = null;
  }
});
