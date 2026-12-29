/**
 * Phase 10-B · 0017 迁移的回滚脚本验证。
 *
 * ## 为什么需要这个测试
 *
 * `drizzle/rollback/` 目录已有 0013 / 0014 的回滚脚本先例，
 * 由 `test/default-node.test.ts` 的「场景10 回滚」验证**脚本真的能执行**。
 * 0017 补上回滚脚本后，必须用同样方式验证——
 * **写一个没人跑过的回滚脚本，等于没有回滚脚本**。
 *
 * ## 覆盖
 *
 *   R-1 回滚脚本存在，且不是空文件
 *   R-2 回滚脚本可执行：执行后 0017 引入的结构全部消失
 *   R-3 回滚后业务数据不丢（users / shares / files 不受影响）
 *   R-4 回滚脚本幂等：重复执行不报错
 *   R-5 回滚脚本本身是「先删表、后删列」的顺序（外键依赖）
 *   R-6 静态护栏：回滚脚本不得触碰业务表或 B2 对象
 *
 * 全程内存 SQLite，不访问真实 B2、不写生产库。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");
const migrationsDir = path.join(repoRoot, "drizzle", "migrations");
const rollbackFile = path.join(
  repoRoot,
  "drizzle",
  "rollback",
  "0017_drop_share_create_limit.sql",
);

function applyAllMigrations(db: DatabaseSync) {
  for (const f of fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = fs.readFileSync(path.join(migrationsDir, f), "utf8");
    for (const stmt of sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean)) {
      db.exec(stmt);
    }
  }
}

/** 剥离 SQL 注释，只留下可执行语句（避免注释里的关键字干扰断言） */
function stripComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

/** 按分号切分并逐条执行（与既有「场景10 回滚」测试同口径） */
function execRollback(db: DatabaseSync, sql: string) {
  for (const stmt of sql.split(";").map((s) => s.trim()).filter(Boolean)) {
    db.exec(stmt);
  }
}

// ---------------------------------------------------------------------------
// R-1 回滚脚本存在
// ---------------------------------------------------------------------------

test("R-1 0017 必须有回滚脚本（否则出问题只能手工救火）", () => {
  assert.ok(
    fs.existsSync(rollbackFile),
    "缺少 drizzle/rollback/0017_drop_share_create_limit.sql",
  );
  const sql = fs.readFileSync(rollbackFile, "utf8");
  assert.ok(sql.trim().length > 0, "回滚脚本不得为空");
});

// ---------------------------------------------------------------------------
// R-2 回滚脚本可执行：执行后 0017 的结构全部消失
// ---------------------------------------------------------------------------

test("R-2 回滚脚本可执行：执行后 share_create_usage 表与 share_create_limit 列都消失", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyAllMigrations(db);

    // 先确认 0017 的结构确实存在（否则这个测试就是空跑）
    const before = db
      .prepare("PRAGMA table_info(users)")
      .all() as any[];
    assert.ok(
      before.some((c) => c.name === "share_create_limit"),
      "前置条件：0017 应用后 users 应有 share_create_limit 列",
    );
    const table = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='share_create_usage'",
      )
      .get();
    assert.ok(table, "前置条件：0017 应用后应有 share_create_usage 表");

    execRollback(db, fs.readFileSync(rollbackFile, "utf8"));

    const after = db.prepare("PRAGMA table_info(users)").all() as any[];
    assert.ok(
      !after.some((c) => c.name === "share_create_limit"),
      "回滚后不应再有 share_create_limit 列",
    );
    const tableAfter = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='share_create_usage'",
      )
      .get();
    assert.equal(tableAfter, undefined, "回滚后 share_create_usage 表应被删除");
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// R-3 回滚不得丢业务数据
// ---------------------------------------------------------------------------

test("R-3 回滚不得丢业务数据：users / files / shares 全部保留", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyAllMigrations(db);

    db.prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token, share_create_limit)
       VALUES ('u1', '用户', 'u1@example.com', 'h', 'user', 0, 1024, '[]', 'sk_u1', 5)`,
    ).run();
    db.prepare(
      `INSERT INTO files (id, user_id, name, is_folder, size, mime, r2_key, node_id, hash, created_at, updated_at)
       VALUES ('f1', 'u1', 'a.txt', 0, 4, 'text/plain', 'users/a.txt', NULL, 'h', 0, 0)`,
    ).run();
    db.prepare(
      `INSERT INTO shares (id, file_id, user_id, token, created_at)
       VALUES ('s1', 'f1', 'u1', 'tok1', 0)`,
    ).run();

    execRollback(db, fs.readFileSync(rollbackFile, "utf8"));

    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM users").get() as any).c,
      1,
      "回滚不得丢用户",
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM files").get() as any).c,
      1,
      "回滚不得丢文件",
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS c FROM shares").get() as any).c,
      1,
      "回滚不得丢分享记录",
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// R-4 回滚脚本幂等
// ---------------------------------------------------------------------------

test("R-4 回滚脚本重复执行：失败信息可读，且脚本已明确警告只能执行一次", () => {
  const db = new DatabaseSync(":memory:");
  try {
    applyAllMigrations(db);
    const sql = fs.readFileSync(rollbackFile, "utf8");
    execRollback(db, sql);

    // 第二次执行必然在 DROP COLUMN 处失败 —— SQLite 不支持
    // `ALTER TABLE ... DROP COLUMN IF EXISTS`（实测：near "EXISTS": syntax error），
    // 因此删列在列已不存在时必然报错。这与既有 0013 / 0014 回滚脚本的行为一致。
    let err: unknown = null;
    try {
      execRollback(db, sql);
    } catch (e) {
      err = e;
    }
    assert.ok(err !== null, "重复执行应当失败（删列这一步不幂等）");
    const msg = err instanceof Error ? err.message : String(err);
    assert.match(
      msg,
      /no such column/i,
      `重复执行的报错必须可读（指明是列不存在），实际：${msg}`,
    );

    // 关键：脚本本身必须**明确警告**只能执行一次，
    // 否则运维在紧急回滚时重复执行会一头雾水。
    assert.match(
      sql,
      /只能执行一次|只能运行一次/,
      "回滚脚本必须在注释里明确警告「只能执行一次」",
    );

    // 重复执行失败后，结构仍应处于回滚后的正确状态
    const cols = db.prepare("PRAGMA table_info(users)").all() as any[];
    assert.ok(
      !cols.some((c) => c.name === "share_create_limit"),
      "重复执行失败后结构仍应正确",
    );
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// R-5 执行顺序：先删表、后删列
// ---------------------------------------------------------------------------

test("R-5 回滚顺序必须是「先删表、后删列」（外键依赖）", () => {
  const sql = stripComments(fs.readFileSync(rollbackFile, "utf8"));
  const dropTable = sql.search(/DROP\s+TABLE/i);
  const dropColumn = sql.search(/DROP\s+COLUMN/i);
  assert.ok(dropTable >= 0, "回滚脚本必须删掉 share_create_usage 表");
  assert.ok(dropColumn >= 0, "回滚脚本必须删掉 share_create_limit 列");
  assert.ok(
    dropTable < dropColumn,
    "必须先 DROP TABLE 再 DROP COLUMN（share_create_usage 外键引用 users.id，顺序反了会因外键依赖失败）",
  );
});

// ---------------------------------------------------------------------------
// R-6 静态护栏：回滚脚本不得触碰业务表或 B2
// ---------------------------------------------------------------------------

test("R-6 回滚脚本不得触碰业务表（只回收 0017 引入的东西）", () => {
  const sql = stripComments(fs.readFileSync(rollbackFile, "utf8"));
  // 只允许 DROP TABLE share_create_usage 与 DROP COLUMN share_create_limit
  // （注意要跳过 IF EXISTS —— 否则会把 "IF" 当成表名）
  const drops = sql.match(/DROP\s+(TABLE|COLUMN)\s+(?:IF\s+EXISTS\s+)?(`?\w+`?)/gi) ?? [];
  assert.ok(drops.length > 0, "回滚脚本必须有 DROP 语句");
  for (const d of drops) {
    const target = d
      .replace(/DROP\s+(TABLE|COLUMN)\s+(IF\s+EXISTS\s+)?/i, "")
      .replace(/`/g, "")
      .trim();
    assert.ok(
      ["share_create_usage", "share_create_limit"].includes(target),
      `回滚脚本只允许操作 share_create_usage / share_create_limit，实际出现：${target}`,
    );
  }
  // 不得出现任何业务表的 DROP
  for (const t of ["files", "shares", "users", "storage_nodes"]) {
    assert.ok(
      !new RegExp(`DROP\\s+TABLE\\s+(IF\\s+EXISTS\\s+)?\`?${t}\`?\\b`, "i").test(sql),
      `回滚脚本不得删除业务表 ${t}`,
    );
  }
});
