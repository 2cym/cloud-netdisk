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

  // D1 对同一个数据库的写事务是**串行**的：并发写请求会排队执行。
  // 这里用一条 Promise 链把 batch 串起来，复刻该语义，
  // 否则测试里的并发切换会出现「事务嵌套」这种真实 D1 里不存在的错误。
  let writeChain: Promise<unknown> = Promise.resolve();

  return {
    prepare(sql: string) {
      return wrap(db.prepare(sql), []);
    },
    /**
     * D1 的 batch() 是**事务性**的：任一语句失败则整批回滚。
     * 这里用 node:sqlite 的显式事务复刻该语义，
     * 否则「切换默认节点失败后状态是否被部分写坏」这类用例根本测不出来。
     */
    batch(stmts: any[]) {
      const run = writeChain.then(async () => {
        db.exec("BEGIN");
        try {
          const out: any[] = [];
          for (const s of stmts) out.push(await s.run());
          db.exec("COMMIT");
          return out;
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // 回滚失败时保留原始错误：它才是我们要断言的根因
          }
          throw err;
        }
      });
      // 链条本身吞掉错误，避免一次失败卡死后续所有 batch
      writeChain = run.catch(() => undefined);
      return run;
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
