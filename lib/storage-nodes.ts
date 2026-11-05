import { eq } from "drizzle-orm";
import { type Db, type Env } from "@/lib/db";
import { storageNodes, type StorageNodeRow } from "@/drizzle/schema";
import { createStorage } from "@/lib/storage";

/** 查第一个启用的存储节点，没有则返回 null。 */
export async function getActiveNode(db: Db): Promise<StorageNodeRow | null> {
  const row = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.isActive, true))
    .limit(1)
    .get();
  return row ?? null;
}

/** 按 id 查存储节点，不存在返回 null。 */
export async function getNodeById(db: Db, nodeId: string | null): Promise<StorageNodeRow | null> {
  if (!nodeId) return null;
  const row = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.id, nodeId))
    .get();
  return row ?? null;
}

/**
 * 根据文件/会话的 nodeId 拿到对应存储客户端；nodeId 为空（老数据/单节点）时回退到 env 兜底。
 * 始终抛不出错：查不到节点时回退到 env，避免破坏现有功能。
 */
export async function getStorageForNode(
  db: Db,
  env: Env,
  nodeId: string | null | undefined,
) {
  if (nodeId) {
    const node = await getNodeById(db, nodeId);
    if (node) return createStorage(node);
  }
  return createStorage(null, env);
}