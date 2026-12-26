/**
 * D5「默认节点」功能测试。
 *
 * 测试栈（全部为真实代码路径，不是打桩）：
 *   - 路由处理器：app/api/upload、app/api/download、app/api/admin/nodes 的真实 route handler
 *   - 数据库：drizzle + D1 驱动，底层 node:sqlite 真实执行 SQL（含真实的部分唯一索引）
 *   - 存储：lib/storage.ts 的真实 S3 客户端（aws4fetch），每个节点一个独立的本地假 S3
 *
 * 因此「文件是否落在默认节点」「默认节点被停用后是否响亮失败」
 * 都是靠**观察对象实际出现在哪个节点的桶里**验证的，不是靠读代码推断。
 *
 * 场景覆盖（与任务书要求的 13 类一一对应，编号见各用例注释）：
 *   1 初次安装            2 只有一个节点        3 多个节点
 *   4 没有默认节点        5 已有默认节点        6 禁用默认节点
 *   7 删除默认节点        8 并发切换            9 迁移失败
 *  10 回滚               11 历史节点兼容       12 上传下载走默认节点
 *  13 默认节点不可用（响亮失败，不静默回退）
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-d5";
const ADMIN_EMAIL = "cymcmx@outlook.com"; // lib/roles.ts 里的主管理员，权限全开

const state: { env: any } = { env: null };

// ---- 全局替身：Cloudflare 上下文与登录态 ----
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

// 真实路由处理器（必须在替身注册之后再 import）
const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const nodesRoute = await import("../app/api/admin/nodes/route.ts");
const nodeRoute = await import("../app/api/admin/nodes/[id]/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");

let sqlite: DatabaseSync;
let s3A: FakeS3;
let s3B: FakeS3;
let s3C: FakeS3;
let legacy: FakeS3;

const NODE_A = "node-a";
const NODE_B = "node-b";
const NODE_C = "node-c";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, "..", "drizzle", "migrations");
const rollbackSqlFile = path.join(here, "..", "drizzle", "rollback", "0013_drop_default_node.sql");

/** 固定节点选择：策略层用 crypto.getRandomValues 在多个启用节点里挑一个。 */
async function withRandomIndex<T>(idx: number, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = idx;
      return arr;
    }
    return original.call(globalThis.crypto, arr);
  };
  try {
    return await fn();
  } finally {
    (globalThis.crypto as any).getRandomValues = original;
  }
}

// ---------------- 数据库小工具 ----------------

function nodeRow(id: string): any {
  return sqlite.prepare("SELECT * FROM storage_nodes WHERE id = ?").get(id);
}

function defaultNodeIds(): string[] {
  return (sqlite.prepare("SELECT id FROM storage_nodes WHERE is_default = 1").all() as any[]).map(
    (r) => r.id,
  );
}

function fileRow(id: string): any {
  return sqlite.prepare("SELECT id, name, node_id, r2_key FROM files WHERE id = ?").get(id);
}

/** 直接改库（绕过 API 保护），用来构造「数据不一致」场景。 */
function forceDefault(id: string | null) {
  sqlite
    .prepare(
      `UPDATE storage_nodes SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END`,
    )
    .run(id ?? "");
}

function clearDefaults() {
  sqlite.prepare("UPDATE storage_nodes SET is_default = 0").run();
}

function objectKeys(s3: FakeS3): string[] {
  return [...s3.objects.keys()];
}

function s3Of(nodeId: string): FakeS3 {
  return nodeId === NODE_A ? s3A : nodeId === NODE_B ? s3B : s3C;
}

// ---------------- 请求小工具 ----------------

async function upload(name: string, content: string, idx = 0): Promise<string> {
  const res = await withRandomIndex(idx, () =>
    uploadRoute.PUT(
      new Request("http://localhost/api/upload?name=" + encodeURIComponent(name), {
        method: "PUT",
        body: content,
        headers: {
          "content-type": "text/plain",
          "content-length": String(Buffer.byteLength(content)),
        },
      }),
    ),
  );
  assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

function postNode(id: string, body: Record<string, unknown>) {
  return nodeRoute.POST(
    new Request(`http://localhost/api/admin/nodes/${id}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: { id } },
  );
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, migrationsDir);

  s3A = await startFakeS3("A");
  s3B = await startFakeS3("B");
  s3C = await startFakeS3("C");
  legacy = await startFakeS3("legacy");

  const passwordHash = await hashPassword("dav-password-123");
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
  insertNode.run(NODE_C, "节点C", s3C.url, "ak-c", "sk-c", "bucket-c");

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    // 环境变量兜底桶：只用于历史数据（node_id 为空）
    B2_ENDPOINT: legacy.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "legacy-ak",
    B2_SECRET_ACCESS_KEY: "legacy-sk",
    B2_BUCKET_NAME: "legacy-bucket",
  };
});

after(async () => {
  await s3A?.close();
  await s3B?.close();
  await s3C?.close();
  await legacy?.close();
  sqlite?.close();
});

// =====================================================================
// 场景 1：初次安装
// =====================================================================

test("场景1 初次安装：迁移后 storage_nodes 含 is_default（默认 0），且没有任何默认节点", () => {
  const cols = sqlite.prepare("PRAGMA table_info(storage_nodes)").all() as any[];
  const col = cols.find((c) => c.name === "is_default");
  assert.ok(col, "storage_nodes 应当有 is_default 列");
  assert.equal(col.notnull, 1, "is_default 必须是 NOT NULL");
  // SQLite 里 DEFAULT false 的字面量就是 false（等价 0）
  assert.ok(
    col.dflt_value === "false" || col.dflt_value === "0",
    `is_default 默认值必须是 0（false），实际 ${col.dflt_value}`,
  );

  // 不写 is_default 的插入必须得到 0（迁移后的历史行语义）
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('probe-default', '探针', 'https://s3.example.com', 'us-west-004', 'ak', 'sk', 'b', 1)`,
    )
    .run();
  assert.equal(nodeRow("probe-default").is_default, 0, "未显式赋值时必须是 0");
  sqlite.prepare("DELETE FROM storage_nodes WHERE id = 'probe-default'").run();

  // 部分唯一索引必须真实存在于表结构里
  const idx = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='storage_nodes_single_default'")
    .get() as any;
  assert.ok(idx, "必须存在 storage_nodes_single_default 索引");
  assert.match(idx.sql, /UNIQUE/i);
  assert.match(idx.sql, /WHERE/i, "必须是**部分**索引（带 WHERE 条件），否则非默认行会互相冲突");

  // 三个既有节点迁移后都不是默认节点
  assert.deepEqual(defaultNodeIds(), [], "初次安装不应存在默认节点");
  assert.equal(nodeRow(NODE_A).is_default, 0);
});

test("场景1b 迁移历史数据：既有节点行迁移后 is_default=0，既有文件归属不变", () => {
  const id = "legacy-file-1";
  sqlite
    .prepare(
      `INSERT INTO files (id, user_id, name, is_folder, size, mime, r2_key, node_id, hash, created_at, updated_at)
       VALUES (?, ?, 'old.txt', 0, 3, 'text/plain', 'users/old.txt', ?, 'h', 0, 0)`,
    )
    .run(id, USER_ID, NODE_A);
  assert.equal(fileRow(id).node_id, NODE_A, "迁移不得改动既有文件的节点归属");
  assert.equal(nodeRow(NODE_A).is_default, 0, "迁移不得凭空把某个节点变成默认节点");
});

// =====================================================================
// 场景 2：只有一个节点
// =====================================================================

test("场景2 只有一个节点：新建文件落到该节点，且不写兜底桶", async () => {
  // 临时停用 B、C，只留 A
  sqlite.prepare("UPDATE storage_nodes SET is_active = 0 WHERE id IN (?, ?)").run(NODE_B, NODE_C);
  try {
    const id = await upload("solo.txt", "solo-body");
    assert.equal(fileRow(id).node_id, NODE_A);
    assert.ok(objectKeys(s3A).some((k) => k.includes(fileRow(id).r2_key)));
    assert.equal(objectKeys(legacy).length, 0, "有节点时不得写环境变量兜底桶");
  } finally {
    sqlite.prepare("UPDATE storage_nodes SET is_active = 1 WHERE id IN (?, ?)").run(NODE_B, NODE_C);
  }
});

// =====================================================================
// 场景 3 / 4：多个节点 + 没有默认节点 → 回退行为保持不变
// =====================================================================

test("场景3 多个节点且无默认节点：新建文件仍按启用节点分流（既有行为不退化）", async () => {
  clearDefaults();
  const ids = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const id = await upload(`split-${i}.txt`, `body-${i}`, i % 3);
    ids.add(fileRow(id).node_id);
  }
  for (const n of ids) {
    assert.ok([NODE_A, NODE_B, NODE_C].includes(n), `文件不得落到未知节点 ${n}`);
  }
  assert.ok(ids.size >= 2, "分流应覆盖多个节点（不是固定落到某一个）");
});

test("场景4 没有默认节点：不报错，回退到既有随机分流（明确回退行为）", async () => {
  clearDefaults();
  assert.deepEqual(defaultNodeIds(), []);
  const res = await upload("fallback.txt", "fallback-body");
  assert.ok(res, "没有默认节点时不应报错");
  assert.ok([NODE_A, NODE_B, NODE_C].includes(fileRow(res).node_id));
});

// =====================================================================
// 场景 5：已有默认节点
// =====================================================================

test("场景5 设为默认节点后：新建文件全部落到默认节点（不再分流）", async () => {
  const res = await postNode(NODE_B, { isDefault: true });
  assert.equal(res.status, 200, `设为默认失败: ${await res.clone().text()}`);
  assert.deepEqual(defaultNodeIds(), [NODE_B], "默认节点应当唯一");

  for (let i = 0; i < 6; i++) {
    const id = await upload(`to-default-${i}.txt`, `body-${i}`, i % 3);
    assert.equal(fileRow(id).node_id, NODE_B, "新建文件必须落到默认节点");
    assert.ok(
      objectKeys(s3B).some((k) => k.includes(fileRow(id).r2_key)),
      "对象必须真的在默认节点的桶里",
    );
    assert.ok(
      !objectKeys(s3A).some((k) => k.includes(fileRow(id).r2_key)),
      "不得写到非默认节点的桶",
    );
  }
});

test("场景5b 切换默认节点：旧默认自动取消，新默认生效，且始终只有一个", async () => {
  const res = await postNode(NODE_C, { isDefault: true });
  assert.equal(res.status, 200);
  assert.deepEqual(defaultNodeIds(), [NODE_C]);

  const id = await upload("after-switch.txt", "after-switch");
  assert.equal(fileRow(id).node_id, NODE_C);
});

test("场景5c 取消默认：回到既有随机分流，且不留下任何默认节点", async () => {
  const res = await postNode(NODE_C, { isDefault: false });
  assert.equal(res.status, 200);
  assert.deepEqual(defaultNodeIds(), [], "取消默认后不应残留默认节点");

  const id = await upload("after-unset.txt", "after-unset");
  assert.ok([NODE_A, NODE_B, NODE_C].includes(fileRow(id).node_id));
});

test("场景5d 节点列表 API 回传 isDefault 标记", async () => {
  await postNode(NODE_A, { isDefault: true });
  const res = await nodesRoute.GET();
  assert.equal(res.status, 200);
  const body = (await res.json()) as { nodes: { id: string; isDefault: boolean }[] };
  const defaults = body.nodes.filter((n) => n.isDefault);
  assert.equal(defaults.length, 1);
  assert.equal(defaults[0].id, NODE_A);
  await postNode(NODE_A, { isDefault: false });
});

test("场景5e 新建节点时直接设为默认：旧默认被取消，新节点成为默认且文件落到它", async () => {
  clearDefaults();
  await postNode(NODE_A, { isDefault: true });
  assert.deepEqual(defaultNodeIds(), [NODE_A]);

  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      body: JSON.stringify({
        name: "新建默认节点",
        endpoint: s3C.url,
        region: "us-west-004",
        accessKey: "ak-new",
        secretKey: "sk-new",
        bucketName: "bucket-new",
        isDefault: true,
      }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(res.status, 201, `新建失败: ${await res.clone().text()}`);
  const created = (await res.json()) as { id: string; isDefault: boolean };
  assert.equal(created.isDefault, true);
  assert.deepEqual(defaultNodeIds(), [created.id], "新建默认节点后旧默认必须被取消");

  // 新建文件必须落到这个新默认节点
  const id = await upload("new-default.txt", "new-default-body");
  assert.equal(fileRow(id).node_id, created.id);
  assert.ok(
    objectKeys(s3C).some((k) => k.startsWith("bucket-new/") && k.includes(fileRow(id).r2_key)),
    "对象必须写在新默认节点的桶里",
  );

  // 清理：删掉临时节点
  clearDefaults();
  sqlite.prepare("DELETE FROM storage_nodes WHERE id = ?").run(created.id);
});

test("场景5f 新建节点（不设为默认）：不影响既有默认节点", async () => {
  clearDefaults();
  await postNode(NODE_B, { isDefault: true });
  const res = await nodesRoute.POST(
    new Request("http://localhost/api/admin/nodes", {
      method: "POST",
      body: JSON.stringify({
        name: "普通新节点",
        endpoint: s3C.url,
        accessKey: "ak-n2",
        secretKey: "sk-n2",
        bucketName: "bucket-n2",
      }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(res.status, 201);
  const created = (await res.json()) as { id: string; isDefault: boolean };
  assert.equal(created.isDefault, false);
  assert.deepEqual(defaultNodeIds(), [NODE_B], "新建普通节点不得影响默认节点");
  sqlite.prepare("DELETE FROM storage_nodes WHERE id = ?").run(created.id);
  clearDefaults();
});

// =====================================================================
// 场景 6：禁用默认节点
// =====================================================================

test("场景6 停用默认节点被拒绝（409），必须先切换或取消默认", async () => {
  await postNode(NODE_A, { isDefault: true });
  const res = await postNode(NODE_A, { isActive: false });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "storage_default_node_disable_blocked");
  assert.equal(nodeRow(NODE_A).is_active, 1, "被拒绝的停用不得改变节点状态");
});

test("场景6b 先取消默认再停用：允许，且节点状态确实变为停用", async () => {
  const cancel = await postNode(NODE_A, { isDefault: false });
  assert.equal(cancel.status, 200);
  const res = await postNode(NODE_A, { isActive: false });
  assert.equal(res.status, 200);
  assert.equal(nodeRow(NODE_A).is_active, 0);

  // 复原
  await postNode(NODE_A, { isActive: true });
});

test("场景6c 同一请求内「取消默认 + 停用」允许（显式意图）", async () => {
  await postNode(NODE_A, { isDefault: true });
  const res = await postNode(NODE_A, { isDefault: false, isActive: false });
  assert.equal(res.status, 200);
  assert.equal(nodeRow(NODE_A).is_default, 0);
  assert.equal(nodeRow(NODE_A).is_active, 0);
  await postNode(NODE_A, { isActive: true });
});

// =====================================================================
// 场景 7：删除默认节点
// =====================================================================

test("场景7 删除默认节点被拒绝（409），必须先切换或取消默认", async () => {
  await postNode(NODE_A, { isDefault: true });
  const res = await nodeRoute.DELETE(
    new Request(`http://localhost/api/admin/nodes/${NODE_A}`, { method: "DELETE" }),
    { params: { id: NODE_A } },
  );
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "storage_default_node_delete_blocked");
  assert.ok(nodeRow(NODE_A), "被拒绝的删除不得真的删掉节点");
  await postNode(NODE_A, { isDefault: false });
});

test("场景7b 非默认节点：无引用时仍可删除；被文件引用时按既有规则拒绝", async () => {
  // 被文件引用 → node_in_use（既有行为不变）
  const id = await upload("ref-file.txt", "ref");
  const refNode = fileRow(id).node_id;
  const used = await nodeRoute.DELETE(
    new Request(`http://localhost/api/admin/nodes/${refNode}`, { method: "DELETE" }),
    { params: { id: refNode } },
  );
  assert.equal(used.status, 400);
  assert.equal(((await used.json()) as { error: string }).error, "node_in_use");

  // 无引用 → 可删除
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES ('node-tmp', '临时节点', ?, 'us-west-004', 'ak-t', 'sk-t', 'bucket-t', 1, 0)`,
    )
    .run(s3C.url);
  const del = await nodeRoute.DELETE(
    new Request("http://localhost/api/admin/nodes/node-tmp", { method: "DELETE" }),
    { params: { id: "node-tmp" } },
  );
  assert.equal(del.status, 200);
  assert.equal(nodeRow("node-tmp"), undefined);
});

// =====================================================================
// 场景 8：并发切换
// =====================================================================

test("场景8 并发切换：数据库部分唯一索引拒绝第二个默认节点（唯一性由数据库保证）", () => {
  clearDefaults();
  // 模拟两个切换动作交错执行：A1 清 B → B1 清 A → A2 置 A 为默认 → B2 置 B 为默认
  sqlite.prepare("UPDATE storage_nodes SET is_default = 0 WHERE id = ?").run(NODE_B);
  sqlite.prepare("UPDATE storage_nodes SET is_default = 0 WHERE id = ?").run(NODE_A);
  sqlite.prepare("UPDATE storage_nodes SET is_default = 1 WHERE id = ?").run(NODE_A);

  assert.throws(
    () => sqlite.prepare("UPDATE storage_nodes SET is_default = 1 WHERE id = ?").run(NODE_B),
    /UNIQUE constraint failed/i,
    "第二个默认节点必须被数据库拒绝",
  );
  assert.deepEqual(defaultNodeIds(), [NODE_A], "冲突后仍然只有一个默认节点");
  clearDefaults();
});

test("场景8b 并发切换：两个并行 API 请求之后仍然至多一个默认节点", async () => {
  clearDefaults();
  const [r1, r2] = await Promise.all([
    postNode(NODE_A, { isDefault: true }),
    postNode(NODE_B, { isDefault: true }),
  ]);
  assert.ok([200, 200].includes(r1.status) || r1.status === 409, `并行切换状态异常 ${r1.status}`);
  assert.ok([200, 200].includes(r2.status) || r2.status === 409, `并行切换状态异常 ${r2.status}`);
  assert.equal(defaultNodeIds().length, 1, "并发切换后必须恰好一个默认节点");
  clearDefaults();
});

// =====================================================================
// 场景 9 / 10：迁移失败与回滚
// =====================================================================

test("场景9 迁移失败：0013 重复执行被拒绝，且失败后表结构与数据保持完好", () => {
  const db = new DatabaseSync(":memory:");
  try {
    // 只跑到 0012（迁移前结构）
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort()
      .filter((f) => f.startsWith("0012") || f.startsWith("0013"));
    // 先应用全部到 0012
    for (const f of fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
      if (f.startsWith("0013")) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
    }
    const before = db.prepare("PRAGMA table_info(storage_nodes)").all() as any[];
    assert.ok(!before.some((c) => c.name === "is_default"), "0013 之前不应有 is_default 列");

    // 应用 0013
    const mig13 = fs.readFileSync(path.join(migrationsDir, "0013_unknown_omega_flight.sql"), "utf8");
    for (const stmt of mig13.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
      db.exec(stmt);
    }
    db.prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('x1', 'X', 'https://s3.example.com', 'us-west-004', 'ak', 'sk', 'b', 1)`,
    ).run();

    // 重复执行 → 失败
    assert.throws(
      () => {
        for (const stmt of mig13.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
          db.exec(stmt);
        }
      },
      /duplicate column name|already exists/i,
      "重复应用 0013 必须失败（迁移不可重复执行）",
    );

    // 失败后状态完好
    const after = db.prepare("PRAGMA table_info(storage_nodes)").all() as any[];
    assert.ok(after.some((c) => c.name === "is_default"), "失败的重复执行不得破坏已有结构");
    const rows = db.prepare("SELECT id, is_default FROM storage_nodes").all() as any[];
    assert.equal(rows.length, 1, "数据不得丢失");
    assert.equal(rows[0].is_default, 0);
    assert.ok(files.length >= 2);
  } finally {
    db.close();
  }
});

test("场景10 回滚：回滚脚本可执行，执行后结构回到迁移前，数据不丢", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const f of fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
    }
    db.prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('x1', 'X', 'https://s3.example.com', 'us-west-004', 'ak', 'sk', 'b', 1)`,
    ).run();

    const rollback = fs.readFileSync(rollbackSqlFile, "utf8");
    for (const stmt of rollback.split(";").map((s) => s.trim()).filter(Boolean)) {
      db.exec(stmt);
    }

    const cols = db.prepare("PRAGMA table_info(storage_nodes)").all() as any[];
    assert.ok(!cols.some((c) => c.name === "is_default"), "回滚后不应再有 is_default 列");
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='storage_nodes_single_default'")
      .get();
    assert.equal(idx, undefined, "回滚后部分唯一索引应被删除");
    const rows = db.prepare("SELECT id FROM storage_nodes").all() as any[];
    assert.equal(rows.length, 1, "回滚不得丢数据");
  } finally {
    db.close();
  }
});

// =====================================================================
// 场景 11：历史节点兼容
// =====================================================================

test("场景11 历史数据兼容：node_id 为空的旧文件仍走环境变量兜底桶", async () => {
  const id = "hist-1";
  sqlite
    .prepare(
      `INSERT INTO files (id, user_id, name, is_folder, size, mime, r2_key, node_id, hash, created_at, updated_at)
       VALUES (?, ?, 'hist.txt', 0, 4, 'text/plain', 'users/hist.txt', NULL, 'h', 0, 0)`,
    )
    .run(id, USER_ID);

  // 兜底桶里放上对象
  await legacy.objects.set("legacy-bucket/users/hist.txt", {
    body: Buffer.from("hist"),
    contentType: "text/plain",
  });

  const before = legacy.requests.length;
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "hist");
  assert.ok(legacy.requests.length > before, "历史文件必须真的读环境变量兜底桶");
});

test("场景11b 历史数据兼容：默认节点切换后，既有文件仍从原节点读取", async () => {
  clearDefaults();
  const id = await upload("drift.txt", "drift-body");
  const owner = fileRow(id).node_id;
  const ownerS3 = s3Of(owner);
  const otherS3 = owner === NODE_A ? s3B : s3A;

  // 把默认节点切到别的节点
  await postNode(owner === NODE_A ? NODE_B : NODE_A, { isDefault: true });

  const beforeOther = otherS3.requests.length;
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "drift-body");
  assert.equal(
    otherS3.requests.slice(beforeOther).filter((r) => r.key.includes(fileRow(id).r2_key)).length,
    0,
    "切换默认节点不得让既有文件漂移到别的节点",
  );
  assert.ok(
    ownerS3.requests.some((r) => r.key.includes(fileRow(id).r2_key)),
    "既有文件必须仍从原节点读取",
  );
  clearDefaults();
});

// =====================================================================
// 场景 12：上传下载走默认节点
// =====================================================================

test("场景12 上传与下载都走默认节点：直传 URL 与中转内容都指向默认节点", async () => {
  clearDefaults();
  await postNode(NODE_C, { isDefault: true });

  const id = await upload("default-flow.txt", "default-flow-body");
  const row = fileRow(id);
  assert.equal(row.node_id, NODE_C);
  assert.ok(objectKeys(s3C).some((k) => k.includes(row.r2_key)), "对象必须在默认节点的桶里");
  assert.ok(!objectKeys(s3A).some((k) => k.includes(row.r2_key)));
  assert.ok(!objectKeys(s3B).some((k) => k.includes(row.r2_key)));

  // 直传：302 的签名 URL 必须指向默认节点
  const direct = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(direct.status, 302);
  const location = direct.headers.get("location")!;
  assert.ok(location.startsWith(s3C.url), `直传 URL 必须指向默认节点，实际 ${location.slice(0, 60)}`);
  assert.ok(location.includes(row.r2_key));

  // 中转：内容必须来自默认节点，且别的节点不得收到请求
  const beforeA = s3A.requests.length;
  const beforeB = s3B.requests.length;
  const proxy = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(proxy.status, 200);
  assert.equal(await proxy.text(), "default-flow-body");
  assert.equal(s3A.requests.length, beforeA, "非默认节点不应收到请求");
  assert.equal(s3B.requests.length, beforeB, "非默认节点不应收到请求");

  clearDefaults();
});

// =====================================================================
// 场景 13：默认节点不可用 → 响亮失败
// =====================================================================

test("场景13 默认节点不可用：新建文件明确报错 503，绝不静默回退到别的节点", async () => {
  clearDefaults();
  await postNode(NODE_B, { isDefault: true });

  // 绕过 API 保护，直接把默认节点停用（模拟数据不一致 / 运维直接改库）
  sqlite.prepare("UPDATE storage_nodes SET is_active = 0 WHERE id = ?").run(NODE_B);

  const beforeA = s3A.requests.length;
  const beforeC = s3C.requests.length;
  const res = await uploadRoute.PUT(
    new Request("http://localhost/api/upload?name=blocked.txt", {
      method: "PUT",
      body: "blocked",
      headers: { "content-type": "text/plain", "content-length": "7" },
    }),
  );
  assert.equal(res.status, 503, `默认节点不可用时应返回 503，实际 ${res.status}`);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "storage_default_node_unavailable");
  assert.equal(s3A.requests.length, beforeA, "不得回退写到别的节点");
  assert.equal(s3C.requests.length, beforeC, "不得回退写到别的节点");

  // 复原
  sqlite.prepare("UPDATE storage_nodes SET is_active = 1 WHERE id = ?").run(NODE_B);
  clearDefaults();
});

test("场景13b 设为默认的前置条件：停用节点与配置不完整节点都不能成为默认节点", async () => {
  // 停用节点
  sqlite.prepare("UPDATE storage_nodes SET is_active = 0 WHERE id = ?").run(NODE_C);
  const disabled = await postNode(NODE_C, { isDefault: true });
  assert.equal(disabled.status, 400);
  assert.equal(
    ((await disabled.json()) as { error: string }).error,
    "storage_default_node_invalid",
  );
  assert.deepEqual(defaultNodeIds(), [], "被拒绝的设为默认不得留下任何默认节点");
  sqlite.prepare("UPDATE storage_nodes SET is_active = 1 WHERE id = ?").run(NODE_C);

  // 配置不完整节点（bucket 为空）
  sqlite.prepare("UPDATE storage_nodes SET bucket_name = '' WHERE id = ?").run(NODE_C);
  const broken = await postNode(NODE_C, { isDefault: true });
  assert.equal(broken.status, 400);
  assert.equal(
    ((await broken.json()) as { error: string }).error,
    "storage_default_node_invalid",
  );
  sqlite.prepare("UPDATE storage_nodes SET bucket_name = 'bucket-c' WHERE id = ?").run(NODE_C);
});

test("场景13c 同一请求不能既停用又设为默认（自相矛盾被拒）", async () => {
  const res = await postNode(NODE_B, { isActive: false, isDefault: true });
  assert.equal(res.status, 400);
  assert.equal(
    ((await res.json()) as { error: string }).error,
    "storage_default_node_invalid",
  );
  assert.equal(nodeRow(NODE_B).is_active, 1);
  assert.equal(nodeRow(NODE_B).is_default, 0);
});

// =====================================================================
// 策略层单元测试（纯函数）
// =====================================================================

test("策略层：新建文件优先落到默认节点；默认节点不可用时报错而非回退", async () => {
  const { resolveForWrite, assertCanSetDefault, assertCanDisableNode, assertCanDeleteNode } =
    await import("../lib/storage-node-policy.ts");

  const mk = (over: Record<string, unknown> = {}) => ({
    id: "n1",
    name: "节点1",
    endpoint: "https://s3.example.com",
    region: "us-west-004",
    accessKey: "ak",
    secretKey: "sk",
    bucketName: "bucket",
    isActive: true,
    ...over,
  });

  const legacyCfg = {
    endpoint: "https://legacy.example.com",
    accessKey: "lak",
    secretKey: "lsk",
    bucketName: "legacy-bucket",
  };

  // 默认节点优先
  const r = resolveForWrite(
    [mk({ id: "a" }), mk({ id: "b", isDefault: true })],
    legacyCfg,
    { existing: false },
  );
  assert.equal(r.kind === "node" && r.node.id, "b");

  // 默认节点停用 → 报错，不回退
  assert.throws(
    () =>
      resolveForWrite(
        [mk({ id: "a" }), mk({ id: "b", isDefault: true, isActive: false })],
        legacyCfg,
        { existing: false },
      ),
    (err: any) => err?.code === "default_node_unavailable",
  );

  // 多个默认节点 → 数据不一致，明确报错
  assert.throws(
    () =>
      resolveForWrite(
        [mk({ id: "a", isDefault: true }), mk({ id: "b", isDefault: true })],
        legacyCfg,
        { existing: false },
      ),
    (err: any) => err?.code === "default_node_unavailable",
  );

  // 设为默认的前置条件
  assert.throws(
    () => assertCanSetDefault(mk({ isActive: false })),
    (err: any) => err?.code === "default_node_invalid",
  );
  assert.throws(
    () => assertCanSetDefault(mk({ bucketName: "" })),
    (err: any) => err?.code === "default_node_invalid",
  );
  // 停用/删除默认节点被拦
  assert.throws(
    () => assertCanDisableNode(mk({ isDefault: true })),
    (err: any) => err?.code === "default_node_disable_blocked",
  );
  assert.throws(
    () => assertCanDeleteNode(mk({ isDefault: true })),
    (err: any) => err?.code === "default_node_delete_blocked",
  );
  // 非默认节点不受影响
  assert.doesNotThrow(() => assertCanDisableNode(mk()));
  assert.doesNotThrow(() => assertCanDeleteNode(mk()));
});

test("策略层：切换计划只清目标以外的默认节点；当前默认节点唯一", async () => {
  const { defaultSwitchPlan, currentDefaultNode } = await import(
    "../lib/storage-node-policy.ts"
  );
  const mk = (id: string, isDefault = false) => ({
    id,
    name: id,
    endpoint: "https://s3.example.com",
    region: "us-west-004",
    accessKey: "ak",
    secretKey: "sk",
    bucketName: "bucket",
    isActive: true,
    isDefault,
  });

  const nodes = [mk("a", true), mk("b"), mk("c")];
  const plan = defaultSwitchPlan(nodes, "c");
  assert.deepEqual(plan.clearIds, ["a"], "只清目标以外的默认节点");
  assert.equal(plan.targetId, "c");
  assert.equal(currentDefaultNode(nodes)?.id, "a");
  assert.equal(currentDefaultNode([mk("a"), mk("b")]), null);
});
