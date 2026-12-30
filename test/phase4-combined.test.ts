/**
 * 第四阶段 · 任务 B：联合数据库测试（D5 默认节点 × Class B 监控）。
 *
 * 目的：在**同一条迁移链**（0013 → 0014）上验证两个功能共存时的行为，
 * 而不是各自在独立分支上自证。第三阶段两个分支各自通过，不等于合并后通过。
 *
 * 测试栈：真实迁移 SQL + 真实 node:sqlite + 真实路由 + 每节点独立假 S3。
 * 全程不接触生产 D1，不消耗真实 B2 额度。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-p4";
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
const nodesRoute = await import("../app/api/admin/nodes/route.ts");
const nodeRoute = await import("../app/api/admin/nodes/[id]/route.ts");
const usageRoute = await import("../app/api/admin/usage/class-b/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const { trackOperation, flushUsage } = await import("../lib/b2-usage.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, "..", "drizzle", "migrations");
const rollbackDir = path.join(here, "..", "drizzle", "rollback");

const NODE_A = "node-a";
const NODE_B = "node-b";

let sqlite: DatabaseSync;
let s3A: FakeS3;
let s3B: FakeS3;

/** 只应用指定序号的迁移（用于模拟「迁移中断」与「单独回滚」）。 */
function applyMigrationsUpTo(db: DatabaseSync, maxIdx: number) {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    const idx = Number(file.slice(0, 4));
    if (idx > maxIdx) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    for (const stmt of sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      db.exec(stmt);
    }
  }
}

function runRollback(name: string, db: DatabaseSync) {
  const sql = fs.readFileSync(path.join(rollbackDir, name), "utf8");
  for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
    db.exec(stmt);
  }
}

function tableNames(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map(
    (r) => r.name,
  );
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map((c) => c.name);
}

function defaultIds(db: DatabaseSync): string[] {
  return (db.prepare("SELECT id FROM storage_nodes WHERE is_default = 1").all() as any[]).map(
    (r) => r.id,
  );
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, migrationsDir);
  s3A = await startFakeS3("A");
  s3B = await startFakeS3("B");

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

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3A.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak-a",
    B2_SECRET_ACCESS_KEY: "sk-a",
    B2_BUCKET_NAME: "bucket-a",
    B2_USAGE_TRACKING: "true",
  };
});

after(async () => {
  await s3A?.close();
  await s3B?.close();
  sqlite?.close();
});

async function upload(name: string, content: string): Promise<string> {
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
}

function fileNodeId(id: string): string {
  return (sqlite.prepare("SELECT node_id FROM files WHERE id = ?").get(id) as any).node_id;
}

// =====================================================================
// 联合迁移
// =====================================================================

test("J1 联合迁移：0013 与 0014 在同一库上依次应用，结构齐全", () => {
  const tables = tableNames(sqlite);
  for (const t of ["b2_usage_hourly", "b2_official_counters", "b2_alert_events", "b2_alert_state"]) {
    assert.ok(tables.includes(t), `缺少表 ${t}`);
  }
  assert.ok(columnNames(sqlite, "storage_nodes").includes("is_default"), "缺少 is_default 列");

  const idx = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='storage_nodes_single_default'")
    .get() as any;
  assert.ok(idx && /WHERE/i.test(idx.sql), "部分唯一索引缺失或退化为普通索引");
});

test("J2 迁移顺序：0013 先于 0014，且两者之间没有互相依赖", () => {
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
  const idx13 = files.findIndex((f) => f.startsWith("0013"));
  const idx14 = files.findIndex((f) => f.startsWith("0014"));
  assert.ok(idx13 >= 0 && idx14 >= 0, "0013 / 0014 必须同时存在");
  assert.ok(idx13 < idx14, "0013 必须排在 0014 之前");
  assert.equal(files.length, new Set(files).size, "迁移文件名不得重复");

  // 0013 只动 storage_nodes；0014 只建监控表 → 两者互不依赖，顺序可交换
  const sql13 = fs.readFileSync(path.join(migrationsDir, files[idx13]), "utf8");
  const sql14 = fs.readFileSync(path.join(migrationsDir, files[idx14]), "utf8");
  assert.match(sql13, /storage_nodes/);
  assert.doesNotMatch(sql13, /b2_/);
  assert.doesNotMatch(sql14, /storage_nodes/);
});

test("J3 迁移中断与恢复：只应用 0013 时 D5 可用，续跑 0014 后两者都可用", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyMigrationsUpTo(db, 13);
    assert.ok(columnNames(db, "storage_nodes").includes("is_default"), "0013 应已加上 is_default");
    assert.ok(!tableNames(db).includes("b2_usage_hourly"), "0014 不应被执行");

    // 续跑 0014
    const files = fs.readdirSync(migrationsDir).filter((f) => f.startsWith("0014"));
    for (const f of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
      for (const stmt of sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean)) {
        db.exec(stmt);
      }
    }
    assert.ok(tableNames(db).includes("b2_usage_hourly"), "续跑后监控表应存在");
    // 0013 的数据在 0014 之后依然保留
    db.prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('n1','N','https://s3.x','us-west-004','ak','sk','b',1)`,
    ).run();
    db.prepare("UPDATE storage_nodes SET is_default = 1 WHERE id = 'n1'").run();
    assert.deepEqual(
      (db.prepare("SELECT id FROM storage_nodes WHERE is_default = 1").all() as any[]).map((r) => r.id),
      ["n1"],
    );
  } finally {
    db.close();
  }
});

test("J4 单独回滚 0014：D5 仍然可用，监控表消失", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyMigrations(db, migrationsDir);
    runRollback("0014_drop_b2_monitoring.sql", db);
    assert.ok(!tableNames(db).includes("b2_usage_hourly"), "回滚后监控表应消失");
    assert.ok(columnNames(db, "storage_nodes").includes("is_default"), "D5 的列不应受影响");

    // D5 的唯一约束在回滚后仍然可用
    db.prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('n1','N','https://s3.x','us-west-004','ak','sk','b',1)`,
    ).run();
    db.prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('n2','N2','https://s3.x','us-west-004','ak','sk','b',1)`,
    ).run();
    db.prepare("UPDATE storage_nodes SET is_default = 1 WHERE id = 'n1'").run();
    assert.throws(
      () => db.prepare("UPDATE storage_nodes SET is_default = 1 WHERE id = 'n2'").run(),
      /UNIQUE/i,
      "第二个默认节点必须被唯一索引拒绝",
    );
    assert.deepEqual(
      (db.prepare("SELECT id FROM storage_nodes WHERE is_default = 1").all() as any[]).map((r) => r.id),
      ["n1"],
    );
  } finally {
    db.close();
  }
});

test("J5 单独回滚 0013：Class B 的表仍在（但 D5 代码必须先回退）", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyMigrations(db, migrationsDir);
    runRollback("0013_drop_default_node.sql", db);
    assert.ok(!columnNames(db, "storage_nodes").includes("is_default"), "is_default 应被移除");
    assert.ok(tableNames(db).includes("b2_usage_hourly"), "Class B 的表不应被 0013 的回滚影响");
  } finally {
    db.close();
  }
});

test("J6 完整联合回滚：回到基线结构（无 is_default、无监控表）", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyMigrations(db, migrationsDir);
    runRollback("0014_drop_b2_monitoring.sql", db);
    runRollback("0013_drop_default_node.sql", db);
    assert.ok(!columnNames(db, "storage_nodes").includes("is_default"));
    for (const t of ["b2_usage_hourly", "b2_official_counters", "b2_alert_events", "b2_alert_state"]) {
      assert.ok(!tableNames(db).includes(t), `${t} 应已被回滚`);
    }
    // 基线的核心表仍在
    for (const t of ["users", "files", "storage_nodes", "shares", "upload_sessions"]) {
      assert.ok(tableNames(db).includes(t), `基线表 ${t} 不应丢失`);
    }
  } finally {
    db.close();
  }
});

// =====================================================================
// 两个功能同时读写
// =====================================================================

test("J7 联合读写：默认节点落文件 + Class B 计数同时正确", async () => {
  // 设为默认节点
  const set = await nodeRoute.POST(
    new Request(`http://localhost/api/admin/nodes/${NODE_B}`, {
      method: "POST",
      body: JSON.stringify({ isDefault: true }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: NODE_B } },
  );
  assert.equal(set.status, 200);
  assert.deepEqual(defaultIds(sqlite), [NODE_B]);

  // 上传：落在默认节点
  const id = await upload("joint.txt", "joint-body");
  assert.equal(fileNodeId(id), NODE_B, "文件必须落在默认节点");
  assert.ok([...s3B.objects.keys()].some((k) => k.includes("bucket-b/")));

  // 直传 → directRedirects
  const direct = await downloadRoute.GET(new Request(`http://localhost/api/download/${id}`), {
    params: { id },
  });
  assert.equal(direct.status, 302);

  // 中转 → proxiedDownloads
  const proxy = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(proxy.status, 200);

  // 计数快照
  const snapRes = await usageRoute.GET();
  const snap = (await snapRes.json()) as any;
  assert.equal(snap.usage.uploads, 1, "上传计数应为 1");
  assert.equal(snap.usage.directRedirects, 1, "直传计数应为 1");
  assert.equal(snap.usage.proxiedDownloads, 1, "中转计数应为 1");
  assert.equal(snap.usage.observedClassB, 2, "观测值 = 上传 + 中转（不含直传）");
  assert.equal(snap.usage.estimatedClassB, 3, "估算值 = 观测 + 直传");
});

test("J8 并发：并行切换默认节点 + 并行下载，计数不丢不乱", async () => {
  sqlite.prepare("UPDATE storage_nodes SET is_default = 0").run();
  await flushUsage(state.env).catch(() => {});

  const reqs = [
    nodeRoute.POST(
      new Request(`http://localhost/api/admin/nodes/${NODE_A}`, {
        method: "POST",
        body: JSON.stringify({ isDefault: true }),
        headers: { "content-type": "application/json" },
      }),
      { params: { id: NODE_A } },
    ),
    nodeRoute.POST(
      new Request(`http://localhost/api/admin/nodes/${NODE_B}`, {
        method: "POST",
        body: JSON.stringify({ isDefault: true }),
        headers: { "content-type": "application/json" },
      }),
      { params: { id: NODE_B } },
    ),
  ];
  await Promise.all(reqs);

  assert.equal(defaultIds(sqlite).length, 1, "并发切换后必须恰好一个默认节点");

  // 并行下载：计数必须完整（一次请求 = 一次计数）
  const id = await upload("concurrent.txt", "concurrent-body");
  await Promise.all(
    [0, 1, 2, 3, 4].map(() =>
      downloadRoute.GET(new Request(`http://localhost/api/download/${id}?proxy=1`), {
        params: { id },
      }),
    ),
  );
  const snap = (await (await usageRoute.GET()).json()) as any;
  assert.ok(
    snap.usage.proxiedDownloads >= 5,
    `5 次并发中转必须被完整计数，实际 ${snap.usage.proxiedDownloads}`,
  );
});

test("J9 数据库异常：计数写入失败不得影响主流程（响亮失败原则不适用于监控）", () => {
  // 构造一个必然写失败的 env
  const brokenEnv = { ...state.env, DB: { prepare: () => ({ bind: () => ({ run: async () => { throw new Error("boom"); } }) }) } };
  assert.doesNotThrow(() => trackOperation(brokenEnv, { proxiedDownloads: 1 }));
  // 正常 env 仍能工作
  assert.doesNotThrow(() => trackOperation(state.env, { proxiedDownloads: 1 }));
});

test("J10 埋点关闭：不写新计数、功能不报错（已缓冲的旧计数仍会被冲刷）", async () => {
  // 先把上一用例可能残留的缓冲冲掉，避免干扰断言
  await flushUsage(state.env).catch(() => {});

  const envOff = { ...state.env, B2_USAGE_TRACKING: undefined };
  const db2 = new DatabaseSync(":memory:");
  try {
    applyMigrations(db2, migrationsDir);
    envOff.DB = makeD1Shim(db2);

    trackOperation(envOff as any, { proxiedDownloads: 5 });
    await flushUsage(envOff as any);
    assert.equal(
      (db2.prepare("SELECT count(*) AS n FROM b2_usage_hourly").get() as any).n,
      0,
      "埋点关闭时不得写入任何计数",
    );

    // 关闭后开启：立即恢复计数
    const envOn = { ...state.env, DB: makeD1Shim(db2) };
    trackOperation(envOn as any, { proxiedDownloads: 3 });
    await flushUsage(envOn as any);
    const rows = db2.prepare("SELECT proxied_downloads FROM b2_usage_hourly").all() as any[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].proxied_downloads, 3);
  } finally {
    db2.close();
  }
});

test("J10b 埋点关闭的边界：关闭只停新计数，不会丢弃已缓冲的计数", async () => {
  // 记录语义事实：缓冲是模块级、与 env 无关；关闭埋点后，已缓冲的增量仍会被下一次冲刷写入。
  const envOff = { ...state.env, B2_USAGE_TRACKING: undefined };
  trackOperation(state.env, { uploads: 1 }); // 正常 env 记账（进入缓冲）
  trackOperation(envOff, { uploads: 99 }); // 关闭的 env 不记账
  const db2 = new DatabaseSync(":memory:");
  try {
    applyMigrations(db2, migrationsDir);
    const envTmp = { ...state.env, DB: makeD1Shim(db2) };
    await flushUsage(envTmp);
    const rows = db2.prepare("SELECT uploads FROM b2_usage_hourly").all() as any[];
    const total = rows.reduce((s, r) => s + Number(r.uploads), 0);
    assert.ok(total >= 1, "已缓冲的计数应当被冲刷");
    assert.ok(total < 99, "关闭埋点的 env 不得产生计数");
  } finally {
    db2.close();
  }
});

test("J11 历史数据兼容：迁移前就存在的文件，迁移后仍按原节点可读", async () => {
  const id = "legacy-joint";
  sqlite
    .prepare(
      `INSERT INTO files (id, user_id, name, is_folder, size, mime, r2_key, node_id, hash, created_at, updated_at)
       VALUES (?, ?, 'legacy.txt', 0, 5, 'text/plain', 'users/legacy.txt', ?, 'h', 0, 0)`,
    )
    .run(id, USER_ID, NODE_A);
  await s3A.objects.set("bucket-a/users/legacy.txt", {
    body: Buffer.from("legacy"),
    contentType: "text/plain",
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "legacy");
});

test("J12 Class B 管理 API：返回快照且不泄露敏感字段（401/403 拒绝路径见 phase4-permission-auth.test.ts）", async () => {
  // 鉴权替身恒为管理员，这里只验证接口存在且不泄露敏感字段。
  // 未登录 → 401、只读管理员 POST → 403 等拒绝分支，
  // 由 test/phase4-permission-auth.test.ts 用可切换角色的替身真实执行。
  const res = await usageRoute.GET();
  assert.equal(res.status, 200);
  const text = JSON.stringify(await res.json());
  assert.ok(!text.includes("secretKey"));
  assert.ok(!text.includes("accessKey"));
  assert.ok(!text.includes("Authorization"));
});
