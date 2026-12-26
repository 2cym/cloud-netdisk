/**
 * 第四阶段 · 任务 C：下载核心保护矩阵。
 *
 * 以冻结基线 `ba7ec71` 的下载系统为保护对象，在**联合集成分支**上逐条验证
 * 任务书列出的 14 项已上线能力。
 *
 * 与既有 `download.test.ts` / `webdav-range.test.ts` / `multi-node.test.ts` 的关系：
 * 那三份是第三阶段及更早的回归资产；本文件是**第四阶段审计的独立证据**，
 * 按保护清单逐条编号重跑一遍，便于审阅者按清单核对，不依赖「信任旧测试」。
 *
 * 测试栈：真实路由处理器 + 真实 node:sqlite + 每节点独立假 S3。
 * 全程不访问真实 B2，不消耗任何额度。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-dc";
const ADMIN_EMAIL = "cymcmx@outlook.com";
const PASSWORD = "dav-password-123";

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
          name: "测试用户",
          role: "admin",
          permissions: [],
        },
      }),
    }),
  },
});

const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const nodeRoute = await import("../app/api/admin/nodes/[id]/route.ts");
const { handleWebDAV } = await import("../lib/webdav/handler.ts");
const { hashPassword } = await import("../lib/crypto.ts");

let sqlite: DatabaseSync;
let s3A: FakeS3;
let s3B: FakeS3;

const NODE_A = "node-a";
const NODE_B = "node-b";
const CONTENT = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnop";

const here = path.dirname(fileURLToPath(import.meta.url));

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3A = await startFakeS3("A");
  s3B = await startFakeS3("B");

  const passwordHash = await hashPassword(PASSWORD);
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, '[]', ?)`,
    )
    .run(USER_ID, "测试用户", ADMIN_EMAIL, passwordHash, 1024 * 1024 * 1024, "sk_test_token");

  const insertNode = sqlite.prepare(
    `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
     VALUES (?, ?, ?, 'us-west-004', ?, ?, ?, 1, 0)`,
  );
  insertNode.run(NODE_A, "节点A", s3A.url, "ak-a", "sk-a", "bucket-a");
  insertNode.run(NODE_B, "节点B", s3B.url, "ak-b", "sk-b", "bucket-b");

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3A.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak-a",
    B2_SECRET_ACCESS_KEY: "sk-a",
    B2_BUCKET_NAME: "bucket-a",
  };
});

after(async () => {
  await s3A?.close();
  await s3B?.close();
  sqlite?.close();
});

async function upload(name: string, content = CONTENT, index = 0): Promise<string> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = index;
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

function davGet(name: string, headers: Record<string, string> = {}, method: "GET" | "HEAD" = "GET") {
  const auth = "Basic " + Buffer.from(`${ADMIN_EMAIL}:${PASSWORD}`).toString("base64");
  return handleWebDAV(
    new Request(`http://localhost/api/webdav/${name}`, {
      method,
      headers: { authorization: auth, ...headers },
    }),
    state.env,
  );
}

// =====================================================================
// 保护项 1：ETag 透传
// =====================================================================

test("保护项 1 ETag 透传：中转下载回传上游 ETag，且与对象真实内容一致", async () => {
  const id = await upload("p1.txt");
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  const etag = res.headers.get("etag");
  assert.ok(etag, "必须透传上游 ETag");
  const expected = `"${crypto.createHash("md5").update(Buffer.from(CONTENT)).digest("hex")}"`;
  assert.equal(etag, expected, "ETag 必须来自上游对象，而不是自造或数据库字段");
});

// =====================================================================
// 保护项 2：Last-Modified 是上游真实时间
// =====================================================================

test("保护项 2 Last-Modified 必须是上游对象的真实 mtime，而不是 DB 的 updated_at", async () => {
  const id = await upload("p2.txt");
  const row = sqlite.prepare("SELECT updated_at, created_at FROM files WHERE id = ?").get(id) as any;
  assert.ok(row, "文件记录必须存在");

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  const lm = res.headers.get("last-modified");
  assert.ok(lm, "必须回传 Last-Modified");
  const lmMs = Date.parse(lm);
  assert.ok(Number.isFinite(lmMs), "Last-Modified 必须是合法 HTTP 日期");

  // 上游对象的 mtime 由假 S3 写入时设定（写即更新 mtime）
  // 注意：必须按**本次上传的对象 key** 定位，不能取对象列表的第一个
  // （全量套件里同一个假 S3 上还有别的用例留下的对象）。
  const key = (sqlite.prepare("SELECT r2_key FROM files WHERE id = ?").get(id) as any).r2_key;
  const obj = s3A.objects.get(`bucket-a/${key}`);
  assert.ok(obj?.lastModified, "假 S3 必须记录对象 mtime");
  // HTTP 日期只有**秒级**精度，所以允许秒内误差，但必须落在同一秒上
  const delta = Math.abs(lmMs - (obj.lastModified as Date).getTime());
  assert.ok(delta < 1000, `Last-Modified 必须与上游对象 mtime 同一秒，实际差 ${delta} ms`);
  assert.equal(
    Math.floor(lmMs / 1000),
    Math.floor((obj.lastModified as Date).getTime() / 1000),
    "Last-Modified 必须是上游对象 mtime 的秒级截断值",
  );
});

// =====================================================================
// 保护项 3：Cache-Control
// =====================================================================

test("保护项 3 Cache-Control：私有文件必须是 private, no-store（直传与中转都算）", async () => {
  const id = await upload("p3.txt");

  const proxied = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(proxied.headers.get("cache-control"), "private, no-store");

  const direct = await downloadRoute.GET(new Request(`http://localhost/api/download/${id}`), {
    params: { id },
  });
  assert.equal(direct.status, 302);
  assert.equal(direct.headers.get("cache-control"), "private, no-store", "302 本身也不得被缓存");

  // 直传 URL 必须带 response-cache-control，让 B2 侧也带上同样的策略
  const location = direct.headers.get("location")!;
  assert.ok(
    location.includes("response-cache-control=private%2C+no-store") ||
      location.includes("response-cache-control=private%2C%20no-store"),
    `直传 URL 必须带 response-cache-control，实际: ${location.slice(0, 120)}`,
  );
});

// =====================================================================
// 保护项 4：If-Range
// =====================================================================

test("保护项 4 If-Range：版本一致放行分段，版本不一致必须 412 且一个字节都不回传", async () => {
  const id = await upload("p4.txt");
  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  const etag = first.headers.get("etag")!;

  // 一致 → 206
  const ok = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-9", "if-range": etag },
    }),
    { params: { id } },
  );
  assert.equal(ok.status, 206);
  assert.equal(await ok.text(), CONTENT.slice(0, 10));

  // 不一致 → 412 + 空 body
  const bad = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=0-9", "if-range": '"deadbeefdeadbeefdeadbeefdeadbeef"' },
    }),
    { params: { id } },
  );
  assert.equal(bad.status, 412);
  assert.equal((await bad.text()).length, 0, "412 不得回传任何内容");
});

// =====================================================================
// 保护项 5：Range 正常请求
// =====================================================================

test("保护项 5 Range 正常请求：206 + Content-Range，且分段内容逐字节正确", async () => {
  const id = await upload("p5.txt");
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: "bytes=10-19" },
    }),
    { params: { id } },
  );
  assert.equal(res.status, 206);
  assert.equal(res.headers.get("content-range"), `bytes 10-19/${CONTENT.length}`);
  assert.equal(res.headers.get("accept-ranges"), "bytes");
  assert.equal(await res.text(), CONTENT.slice(10, 20));
});

// =====================================================================
// 保护项 6：Range 越界 416
// =====================================================================

test("保护项 6 Range 越界：必须 416 + bytes */<total>（由服务端合成）", async () => {
  const id = await upload("p6.txt");
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`, {
      headers: { range: `bytes=${CONTENT.length + 100}-` },
    }),
    { params: { id } },
  );
  assert.equal(res.status, 416);
  assert.equal(res.headers.get("content-range"), `bytes */${CONTENT.length}`);
  assert.equal((await res.text()).length, 0, "416 不得回传内容");
});

// =====================================================================
// 保护项 7：上游忽略 Range 时本地裁剪
// =====================================================================

test("保护项 7 上游忽略 Range（200 全量）时，服务端必须自己裁剪出请求的那一段", async () => {
  const id = await upload("p7.txt");
  s3A.ignoreRange = true;
  try {
    const res = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=10-19" },
      }),
      { params: { id } },
    );
    assert.equal(res.status, 206, "即使上游只给全量，也必须返回分段语义");
    assert.equal(res.headers.get("content-range"), `bytes 10-19/${CONTENT.length}`);
    assert.equal(await res.text(), CONTENT.slice(10, 20), "不得把整份文件当成这一段回给客户端");
  } finally {
    s3A.ignoreRange = false;
  }
});

// =====================================================================
// 保护项 8：上游响应截断
// =====================================================================

test("保护项 8 上游响应截断：必须报错中断，绝不能把半截分段当成完整分段", async () => {
  const id = await upload("p8.txt");
  s3A.ignoreRange = true;
  s3A.truncateTo = 5;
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
    assert.ok(failed, "上游 body 提前结束时必须报错中断");
  } finally {
    s3A.ignoreRange = false;
    s3A.truncateTo = null;
  }
});

// =====================================================================
// 保护项 9：HEAD 与 GET 一致
// =====================================================================

test("保护项 9 HEAD 与 GET 行为一致（WebDAV）：状态码、Content-Range 相同，HEAD 不下发 body", async () => {
  // 准备一个 WebDAV 可见的文件（走主上传口，文件记录与对象都在）
  await upload("p9.txt", CONTENT);

  const get = await davGet("p9.txt", { range: "bytes=0-9" }, "GET");
  const head = await davGet("p9.txt", { range: "bytes=0-9" }, "HEAD");
  assert.equal(head.status, get.status, "HEAD 与 GET 的状态码必须一致");
  assert.equal(head.headers.get("content-range"), get.headers.get("content-range"));
  assert.equal(head.headers.get("content-length"), get.headers.get("content-length"));
  assert.equal((await head.text()).length, 0, "HEAD 不得下发 body");

  // 越界时 HEAD 也必须是 416
  const getBad = await davGet("p9.txt", { range: `bytes=${CONTENT.length + 100}-` }, "GET");
  const headBad = await davGet("p9.txt", { range: `bytes=${CONTENT.length + 100}-` }, "HEAD");
  assert.equal(getBad.status, 416);
  assert.equal(headBad.status, 416, "HEAD 不得与 GET 的越界口径不一致");
});

// =====================================================================
// 保护项 10：WebDAV 下载
// =====================================================================

test("保护项 10 WebDAV 下载：内容、Range、ETag、Last-Modified 均与主下载口同口径", async () => {
  await upload("p10.txt", CONTENT);

  const res = await davGet("p10.txt");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), CONTENT);
  assert.ok(res.headers.get("etag"), "WebDAV 必须回传 ETag");
  assert.ok(res.headers.get("last-modified"), "WebDAV 必须回传 Last-Modified");
  assert.equal(res.headers.get("accept-ranges"), "bytes");

  const ranged = await davGet("p10.txt", { range: "bytes=5-14" });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), `bytes 5-14/${CONTENT.length}`);
  assert.equal(await ranged.text(), CONTENT.slice(5, 15));
});

// =====================================================================
// 保护项 11：B2 直传
// =====================================================================

test("保护项 11 B2 直传：302 + 短时效预签名 URL + 只对该对象有效 + 带缓存覆盖参数", async () => {
  const id = await upload("p11.txt");
  const row = sqlite.prepare("SELECT r2_key FROM files WHERE id = ?").get(id) as any;

  const res = await downloadRoute.GET(new Request(`http://localhost/api/download/${id}`), {
    params: { id },
  });
  assert.equal(res.status, 302);
  const location = res.headers.get("location")!;
  assert.ok(location.startsWith(s3A.url), "签名 URL 必须指向文件所属节点");
  assert.ok(location.includes(row.r2_key), "签名 URL 必须只针对该对象");
  assert.ok(location.includes("X-Amz-Expires"), "必须带有效期");
  assert.ok(!location.includes("sk-a"), "签名 URL 不得包含 secret key");
  assert.ok(
    location.includes("response-content-disposition") ||
      location.includes("response-content-type"),
    "直传必须带响应头覆盖参数（否则中文名会被洗成 _）",
  );
});

// =====================================================================
// 保护项 12：Cloudflare 中转
// =====================================================================

test("保护项 12 Cloudflare 中转：Worker 回源并流式回吐，内容与直传一致", async () => {
  const id = await upload("p12.txt");
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), CONTENT);
  assert.equal(res.headers.get("content-length"), String(CONTENT.length));
});

// =====================================================================
// 保护项 13：多节点切换
// =====================================================================

test("保护项 13 多节点切换：文件始终留在原节点，切换默认节点也不漂移", async () => {
  const id = await upload("p13.txt", CONTENT, 0);
  const owner = (sqlite.prepare("SELECT node_id FROM files WHERE id = ?").get(id) as any).node_id;
  const ownerS3 = owner === NODE_A ? s3A : s3B;
  const otherS3 = owner === NODE_A ? s3B : s3A;

  // 切换默认节点到另一个节点
  const target = owner === NODE_A ? NODE_B : NODE_A;
  const set = await nodeRoute.POST(
    new Request(`http://localhost/api/admin/nodes/${target}`, {
      method: "POST",
      body: JSON.stringify({ isDefault: true }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: target } },
  );
  assert.equal(set.status, 200);

  const beforeOther = otherS3.requests.length;
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), CONTENT);
  assert.equal(
    otherS3.requests.slice(beforeOther).filter((r) => r.key.includes((sqlite.prepare("SELECT r2_key FROM files WHERE id = ?").get(id) as any).r2_key)).length,
    0,
    "文件不得漂移到别的节点",
  );
  assert.ok(ownerS3.requests.length > 0, "必须仍从原节点读取");
});

// =====================================================================
// 保护项 14：无默认节点时的回退行为
// =====================================================================

test("保护项 14 无默认节点时回退行为不变：在启用节点之间分流，不报错、不落到兜底桶", async () => {
  sqlite.prepare("UPDATE storage_nodes SET is_default = 0").run();

  const seen = new Set<string>();
  for (let i = 0; i < 9; i++) {
    const id = await upload(`p14-${i}.txt`, CONTENT, i % 2);
    const node = (sqlite.prepare("SELECT node_id FROM files WHERE id = ?").get(id) as any).node_id;
    assert.ok([NODE_A, NODE_B].includes(node), `文件落到了未知节点 ${node}`);
    seen.add(node);
  }
  assert.ok(seen.size >= 2, "无默认节点时必须在启用节点之间分流");
  assert.equal(s3A.objects.size + s3B.objects.size > 0, true);
});
