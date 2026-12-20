import { getTableName } from "drizzle-orm";

/**
 * 轻量 D1 替身：只为测试 storage_nodes 的解析逻辑。
 *
 * 支持 storage-nodes.ts 用到的查询形态：
 *   db.select().from(table).where(cond).all() / .get()
 *
 * where 条件只处理 eq(column, value) 组合——这正是 storage_nodes 查询用到的全部形态。
 */

type Row = Record<string, any>;

/**
 * 从 drizzle 的 eq() 条件里还原出「列名 + 比较值」。
 *
 * eq(col, value) 展开后的 queryChunks 形如：
 *   [StringChunk, Column, StringChunk, Param(value), StringChunk]
 * 其中 Column 拥有 name / table 属性，Param 持有真正的比较值。
 */
function extractColumnAndValue(cond: any): { column: string; value: any } | null {
  if (!cond || !Array.isArray(cond.queryChunks)) return null;
  const chunks = cond.queryChunks;

  let column: string | null = null;
  for (const chunk of chunks) {
    if (
      chunk &&
      typeof chunk === "object" &&
      typeof chunk.name === "string" &&
      chunk.table !== undefined
    ) {
      column = chunk.name;
      break;
    }
  }
  if (!column) return null;

  let value: any;
  for (const chunk of chunks) {
    if (chunk?.constructor?.name === "Param") {
      value = chunk.value;
      break;
    }
  }
  if (value === undefined) return null;
  return { column, value };
}

export function makeFakeDb(tables: Record<string, Row[]>) {
  function rowsOf(table: any): Row[] {
    const name = getTableName(table);
    return tables[name] ?? [];
  }

  function applyWhere(rows: Row[], cond: any): Row[] {
    const parsed = extractColumnAndValue(cond);
    if (!parsed) return rows;
    return rows.filter((r) => r[parsed.column] === parsed.value);
  }

  const db: any = {
    select(_fields?: any) {
      let rows: Row[] = [];
      let cond: any = null;
      const builder: any = {
        from(table: any) {
          rows = rowsOf(table);
          return builder;
        },
        where(c: any) {
          cond = c;
          return builder;
        },
        async all() {
          return applyWhere(rows, cond);
        },
        async get() {
          return applyWhere(rows, cond)[0] ?? undefined;
        },
      };
      return builder;
    },
  };

  return db;
}
