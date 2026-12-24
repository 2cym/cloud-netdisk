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
