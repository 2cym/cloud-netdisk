/**
 * node:sqlite 的最小类型声明。
 *
 * 项目里的 @types/node 是 v20，尚未包含 node:sqlite；
 * 测试运行在 Node 26 上，原生支持 node:sqlite，这里只补类型，不影响运行。
 */
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(location?: string, options?: Record<string, unknown>);
    prepare(sql: string): StatementSync;
    exec(sql: string): void;
    close(): void;
  }

  export class StatementSync {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  }
}
