import { eq } from "drizzle-orm";
import { type Db, type Env } from "@/lib/db";
import { storageNodes, type StorageNodeRow } from "@/drizzle/schema";
import { createStorage, type Storage } from "@/lib/storage";
import {
  StorageNodeError,
  resolveForRead,
  resolveForWrite,
  storageErrorStatus,
  type LegacyStorageConfig,
  type NodeLike,
} from "@/lib/storage-node-policy";

export { StorageNodeError };
export type { LegacyStorageConfig, NodeLike };

/**
 * 节点行 → 策略层所需的最小结构。
 *
 * 统一把 isDefault 收敛成明确的 boolean（缺省视为 false），
 * 避免「undefined」在多层传递中变成隐式真值陷阱。
 */
function toNodeLike(row: NodeLike | StorageNodeRow): NodeLike & { isDefault: boolean } {
  return { ...row, isDefault: row.isDefault === true };
}

/** 按 id 查存储节点，不存在返回 null。 */
export async function getNodeById(
  db: Db,
  nodeId: string | null | undefined,
): Promise<StorageNodeRow | null> {
  const id = nodeId?.trim();
  if (!id) return null;
  const row = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.id, id))
    .get();
  return row ?? null;
}

/** 全部存储节点（含停用）。 */
export async function listNodes(db: Db): Promise<StorageNodeRow[]> {
  return await db.select().from(storageNodes).all();
}

/** 处于启用状态的存储节点。 */
export async function listActiveNodes(db: Db): Promise<StorageNodeRow[]> {
  return await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.isActive, true))
    .all();
}

/** 环境变量兜底桶配置（历史数据 / 未配置任何节点的部署）。 */
export function legacyConfigFromEnv(env: any): LegacyStorageConfig {
  return {
    endpoint: env?.B2_ENDPOINT || process.env.B2_ENDPOINT || "",
    accessKey: env?.B2_ACCESS_KEY_ID || process.env.B2_ACCESS_KEY_ID || "",
    secretKey: env?.B2_SECRET_ACCESS_KEY || process.env.B2_SECRET_ACCESS_KEY || "",
    bucketName: env?.B2_BUCKET_NAME || process.env.B2_BUCKET_NAME || "",
  };
}

/**
 * 环境变量兜底桶的存储客户端。
 * 配置不完整时转成 StorageNodeError，让调用方能返回明确的 503 而不是 500。
 */
function createLegacyStorage(env: Env): Storage {
  try {
    return createStorage(null, env);
  } catch (err) {
    throw new StorageNodeError(
      "storage_not_configured",
      "环境变量兜底的 B2 配置不完整（endpoint / access key / secret key / bucket）",
    );
  }
}

/**
 * 解析「读取既有文件」用的存储客户端。
 *
 * - nodeId 非空 → 必须命中对应节点；节点不存在 / 配置不完整时抛 StorageNodeError，
 *   **绝不静默回退到其他节点或环境变量兜底桶**。
 * - nodeId 为空（历史数据）→ 回退到环境变量兜底桶，保持老文件可访问。
 */
export async function getStorageForNode(
  db: Db,
  env: Env,
  nodeId: string | null | undefined,
): Promise<Storage> {
  const resolved = await resolveStorageForFile(db, env, nodeId);
  return resolved.storage;
}

/**
 * 同 getStorageForNode，但一并返回命中的节点信息（便于日志与错误提示）。
 */
export async function resolveStorageForFile(
  db: Db,
  env: Env,
  nodeId: string | null | undefined,
): Promise<{ storage: Storage; node: StorageNodeRow | null; nodeId: string | null }> {
  const id = nodeId?.trim() ? nodeId.trim() : null;
  const node = id ? await getNodeById(db, id) : null;
  const decision = resolveForRead(id, node ? toNodeLike(node) : null);

  if (decision.kind === "legacy") {
    return { storage: createLegacyStorage(env), node: null, nodeId: null };
  }
  return {
    storage: createStorage(toNodeLike(decision.node)),
    node,
    nodeId: decision.node.id,
  };
}

/**
 * 选择「新写入对象」的存储目标。
 *
 * - 有启用节点 → 在启用节点中分流（停用节点不会收到新数据）
 * - 一个节点都没配 → 回退环境变量兜底桶
 * - 有节点但全部停用 → 抛错，避免把新文件写进未知的桶
 *
 * @param opts.existing        是否覆盖写既有文件
 * @param opts.existingNodeId  覆盖写场景下文件原有的 nodeId（历史数据为 null）
 */
export async function pickStorageForWrite(
  db: Db,
  env: Env,
  opts: { existing: boolean; existingNodeId?: string | null } = { existing: false },
): Promise<{ storage: Storage; node: StorageNodeRow | null; nodeId: string | null }> {
  const nodes = await listNodes(db);
  const decision = resolveForWrite(
    nodes.map(toNodeLike),
    legacyConfigFromEnv(env),
    opts,
  );

  if (decision.kind === "legacy") {
    return { storage: createLegacyStorage(env), node: null, nodeId: null };
  }
  const node = nodes.find((n) => n.id === decision.node.id) ?? null;
  return {
    storage: createStorage(toNodeLike(decision.node)),
    node,
    nodeId: decision.node.id,
  };
}

/**
 * 把多节点路由错误翻译成可返回给客户端的结果。
 * 非 StorageNodeError 返回 null，由调用方按普通异常处理。
 */
export function storageNodeErrorPayload(
  err: unknown,
): { status: number; error: string; message: string; nodeId: string | null } | null {
  if (!(err instanceof StorageNodeError)) return null;
  const { status, error } = storageErrorStatus(err.code);
  return {
    status,
    error,
    message: err.message,
    nodeId: err.nodeId,
  };
}
