/**
 * Phase 10 方向 1 · 存储节点变更的审计留痕测试。
 *
 * 背景：`app/api/admin/nodes/route.ts` 的 POST（新建存储节点 / 把新节点设为默认）
 * 此前**完全没有审计日志** —— 而这是影响面最大的基础设施变更：
 * 带 isDefault=true 的新建会**改变之后所有新上传文件的落点**。
 * 出了事无法回答「谁在什么时候把默认节点换到了哪里」。
 *
 * 本测试锁定两件事：
 *   1. 新建节点必须留下审计记录（操作者、对象、关键参数）；
 *   2. 审计记录里**绝不能出现** accessKey / secretKey（审计日志是明文存储的，
 *      任何凭据进入它都等于泄露）。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";
const SECRET = "super-secret-key-value";
const ACCESS = "AKIAEXAMPLEACCESSKEY";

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

const nodesRoute = await import("../app/api/admin/nodes/route.ts");

let sqlite: DatabaseSync;
const here = path.dirname(fileURLToPath(import.meta.url));

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES ('u-main', '主管理员', ?, 'h', 'admin', 0, 1073741824, '[]', 'sk_main')`,
    )
    .run(MAIN_ADMIN_EMAIL);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_BUCKET_NAME: "bucket-default",
  };
  state.session = {
    user: {
      id: "u-main",
      email: MAIN_ADMIN_EMAIL,
      name: "主管理员",
      role: "admin",
      permissions: "[]",
    },
  };
});

after(() => {
  sqlite?.close();
});

/**
 * 审计记录列表（按**插入顺序**倒序）。
 *
 * 注意：不能用 `ORDER BY id` —— audit_logs.id 是 UUID 主键，
 * 字符串排序与插入顺序无关，会让「最后一条」随机落到任意一条上
 * （本测试第一次跑就因为这个偶发通过了一次）。
 * SQLite 的隐式 rowid 才是插入顺序；生产查询用 createdAt DESC，与本测试目标一致。
 */
function auditRows() {
  return sqlite
    .prepare(
      "SELECT action, target_id, user_id, user_email, details FROM audit_logs ORDER BY rowid DESC",
    )
    .all() as any[];
}

test("P10-1 新建存储节点必须留下审计日志（含操作者与关键参数）", async () => {
  const before = auditRows().length;

  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "节点A",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
        accessKey: ACCESS,
        secretKey: SECRET,
        bucketName: "bucket-a",
      }),
    }),
  );
  assert.equal(res.status, 201, `新建节点应成功，实际 ${res.status} ${await res.clone().text()}`);
  const created = (await res.json()) as { id: string; isDefault: boolean };

  const rows = auditRows();
  assert.equal(rows.length, before + 1, "新建节点必须新增一条审计日志");

  const row = rows[0];
  assert.equal(row.action, "node.create", `审计动作应为 node.create，实际 ${row.action}`);
  assert.equal(row.target_id, created.id, "审计的 target 必须是新建节点的 id");
  assert.equal(row.user_id, "u-main", "审计必须记录操作者");
  assert.equal(row.user_email, MAIN_ADMIN_EMAIL, "审计必须记录操作者邮箱");

  const details = JSON.parse(row.details) as Record<string, unknown>;
  assert.equal(details.name, "节点A");
  assert.equal(details.endpoint, "https://s3.us-west-004.backblazeb2.com");
  assert.equal(details.region, "us-west-004");
  assert.equal(details.bucketName, "bucket-a");
  assert.equal(details.isDefault, false);
});

test("P10-2 审计日志绝不能包含 accessKey / secretKey", async () => {
  // 造一个含明显可识别密钥的节点
  await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "节点B",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        accessKey: "AKIALEAKTHISKEY",
        secretKey: "LEAKTHISsecretvalue",
        bucketName: "bucket-b",
      }),
    }),
  );

  const raw = JSON.stringify(auditRows());
  assert.ok(
    !raw.includes("LEAKTHISsecretvalue"),
    "审计日志绝不能包含 secretKey 明文",
  );
  assert.ok(
    !raw.includes("AKIALEAKTHISKEY"),
    "审计日志绝不能包含 accessKey 明文",
  );
  assert.ok(
    !raw.includes(SECRET),
    "审计日志绝不能包含任何 secretKey 明文",
  );
});

test("P10-3 把新节点设为默认时也必须留痕，且记录 isDefault=true", async () => {
  const before = auditRows().length;
  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "默认节点",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        accessKey: ACCESS,
        secretKey: SECRET,
        bucketName: "bucket-default2",
        isDefault: true,
      }),
    }),
  );
  assert.equal(res.status, 201, `新建默认节点应成功，实际 ${res.status}`);

  const rows = auditRows();
  assert.equal(rows.length, before + 1, "设为默认节点也必须留痕");
  const details = JSON.parse(rows[0].details) as Record<string, unknown>;
  assert.equal(
    details.isDefault,
    true,
    "审计必须记录 isDefault=true（这是改变全局落点的关键动作）",
  );
});

test("P10-4 审计失败不得阻断节点创建（审计是旁路，不是主链路）", async () => {
  // 破坏 audit_logs 表（模拟审计写入失败），节点仍应创建成功
  sqlite.exec("DROP TABLE audit_logs");
  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "节点C",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        accessKey: ACCESS,
        secretKey: SECRET,
        bucketName: "bucket-c",
      }),
    }),
  );
  assert.equal(
    res.status,
    201,
    `审计表不可用时节点创建仍须成功，实际 ${res.status}`,
  );
});
