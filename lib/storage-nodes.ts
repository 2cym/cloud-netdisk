import { eq } from "drizzle-orm";
import { type Db, type Env } from "@/lib/db";
import { storageNodes, type StorageNodeRow } from "@/drizzle/schema";
import { createStorage } from "@/lib/storage";

/**
 * 为新上传挑一个启用节点：
 * - 0 个 → null（调用方回退 env 兜底）
 * - 1 个 → 直接返回
 * - 多个 → 均匀随机，避免永远只有最早插入的那个节点吃到流量。
 * 注：storage_nodes 表没有 created_at 列（0005 迁移未建），故按随机而非时间排序。
 */
export async function getActiveNode(db: Db): Promise<StorageNodeRow | null> {
  const nodes = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.isActive, true))
    .all();
  if (nodes.length === 0) return null;
  if (nodes.length === 1) return nodes[0];
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return nodes[buf[0] % nodes.length];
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