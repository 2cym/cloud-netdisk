import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * 用 Node 内置 SQLite 模拟 D1，让 drizzle 的 D1 驱动跑在真实的 SQL 上。
 *
 * D1 与 node:sqlite 的差异只有 API 形状：
 *   D1:  stmt.bind(...params).all() → { results: rows }
 *   本替身把 node:sqlite 的 StatementSync 包成同样的形状。
 */

export type D1Shim = {
  prepare(sql: string): any;
  batch(stmts: any[]): Promise<any[]>;
};

export function makeD1Shim(db: DatabaseSync): D1Shim {
  function wrap(stmt: any, params: any[]) {
    return {
      bind(...p: any[]) {
        return wrap(stmt, p);
      },
      async all() {
        return { results: stmt.all(...params), success: true, meta: {} };
      },
      async raw() {
        return stmt.all(...params).map((r: any) => Object.values(r));
      },
      async run() {
        const info = stmt.run(...params);
        return {
          success: true,
          results: [],
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql: string) {
      return wrap(db.prepare(sql), []);
    },
    async batch(stmts: any[]) {
      const out: any[] = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

/** 依次执行 drizzle/migrations 下的全部迁移，得到与生产一致的表结构。 */
export function applyMigrations(db: DatabaseSync, migrationsDir: string) {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    const statements = sql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      db.exec(stmt);
    }
  }
  return files.length;
}
