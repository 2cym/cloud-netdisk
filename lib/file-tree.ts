import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { files } from "@/drizzle/schema";

export type SubtreeObject = { key: string; nodeId: string | null };

/**
 * 广度优先收集某节点下的整棵子树（含根节点）。
 * - ids：用于 D1 批量软删除 / 彻底删除 / 恢复
 * - objects：可物理删除的 B2 对象（文件才有），带 nodeId 以便按节点路由客户端
 */
export async function collectSubtree(
  db: Db,
  userId: string,
  rootId: string,
): Promise<{ ids: string[]; objects: SubtreeObject[] }> {
  const ids: string[] = [rootId];
  const objects: SubtreeObject[] = [];
  const queue: string[] = [rootId];

  while (queue.length) {
    const batch = queue.splice(0, 50);
    const rows = await db
      .select()
      .from(files)
      .where(and(eq(files.userId, userId), inArray(files.parentId, batch)))
      .all();
    for (const r of rows) {
      ids.push(r.id);
      if (r.isFolder) queue.push(r.id);
      else if (r.r2Key) objects.push({ key: r.r2Key, nodeId: r.nodeId ?? null });
    }
  }

  return { ids, objects };
}
