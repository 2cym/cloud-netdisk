import { and, eq, isNull, sql } from "drizzle-orm";
import { files, type FileRow } from "@/drizzle/schema";
import type { Db } from "@/lib/db";

/** WebDAV 挂载根路径：Windows 里填 https://host/api/webdav */
export const DAV_BASE = "/api/webdav";

/**
 * 把 URL 路径拆成相对挂载根的层级片段。
 * 会去掉 base 前缀与首尾斜杠，并对每段做一次解码。
 */
export function davSegments(pathname: string): string[] {
  let rest = pathname;
  if (rest.startsWith(DAV_BASE)) rest = rest.slice(DAV_BASE.length);
  rest = rest.replace(/^\/+|\/+$/g, "");
  if (!rest) return [];

  return rest.split("/").map((seg) => {
    try {
      return decodeURIComponent(seg);
    } catch {
      return seg;
    }
  });
}

/** 生成 href：集合以 / 结尾，路径段逐一编码 */
export function davHref(segments: string[], isCollection: boolean): string {
  const encoded = segments.map((s) => encodeURIComponent(s)).join("/");
  const base = segments.length ? `${DAV_BASE}/${encoded}` : `${DAV_BASE}/`;
  return isCollection && !base.endsWith("/") ? `${base}/` : base;
}

/**
 * 在指定父目录下按名称查子项。
 * 先精确匹配；未命中再做一次大小写不敏感匹配——Windows 客户端不区分大小写，
 * 用户重命名大小写后仍会按旧写法请求。
 */
export async function findChild(
  db: Db,
  userId: string,
  parentId: string | null,
  name: string,
): Promise<FileRow | null> {
  const parentCond = parentId ? eq(files.parentId, parentId) : isNull(files.parentId);

  const exact = await db
    .select()
    .from(files)
    .where(
      and(
        eq(files.userId, userId),
        eq(files.isDeleted, false),
        eq(files.name, name),
        parentCond,
      ),
    )
    .get();
  if (exact) return exact;

  const ci = await db
    .select()
    .from(files)
    .where(
      and(
        eq(files.userId, userId),
        eq(files.isDeleted, false),
        sql`lower(${files.name}) = lower(${name})`,
        parentCond,
      ),
    )
    .get();
  return ci ?? null;
}

/**
 * 按层级逐级解析路径。
 * segments 为空表示挂载根（虚拟集合，node 为 null）。
 * 任一层不存在即返回 node=null，调用方据此返回 404。
 */
export async function resolveDavPath(
  db: Db,
  userId: string,
  segments: string[],
): Promise<{ node: FileRow | null }> {
  let parentId: string | null = null;
  let node: FileRow | null = null;

  for (const seg of segments) {
    const row = await findChild(db, userId, parentId, seg);
    if (!row) return { node: null };
    node = row;
    parentId = row.id;
  }

  return { node };
}

/** 列出某目录的直接子项（根目录传 null） */
export async function listChildren(
  db: Db,
  userId: string,
  parentId: string | null,
): Promise<FileRow[]> {
  return db
    .select()
    .from(files)
    .where(
      and(
        eq(files.userId, userId),
        eq(files.isDeleted, false),
        parentId ? eq(files.parentId, parentId) : isNull(files.parentId),
      ),
    )
    .all();
}
