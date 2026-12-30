/**
 * 存储节点解析策略（纯函数层）。
 *
 * 这里不碰 D1、不碰 S3 客户端，只回答一个问题：
 * 「某条记录上的 nodeId 到底应该落到哪个存储节点上？」
 *
 * 抽出独立模块的原因：多节点最容易出事的不是网络调用，而是**路由判定**——
 * nodeId 为空时该不该回退、nodeId 非空但查不到节点时该怎么办、
 * 节点被停用后读取和写入分别怎么办。这些规则必须能被单元测试逐条钉死。
 *
 * 核心不变式：
 * 1. nodeId 非空 → 必须解析到唯一节点；解析不到就抛错，**绝不静默回退到别的节点**。
 * 2. nodeId 为空 → 判定为历史数据，走环境变量兜底桶（兼容既有单节点部署）。
 * 3. 停用（isActive=false）只影响「新写入」，不影响「读取既有文件」。
 */

export type StorageNodeErrorCode =
  /** nodeId 非空，但 storage_nodes 表里没有这条记录 */
  | "node_not_found"
  /** 节点存在，但处于停用状态，且本次操作需要写入 */
  | "node_disabled"
  /** 节点存在，但 endpoint / key / bucket 等配置不完整 */
  | "node_misconfigured"
  /** 存在节点但没有任何启用节点，且本次操作需要新写入 */
  | "no_active_node"
  /** 既没有可用节点，环境变量兜底配置也不完整 */
  | "storage_not_configured"
  /** 设置了默认节点，但该节点当前不可用（停用或配置不完整） */
  | "default_node_unavailable"
  /** 试图停用当前默认节点（必须先切换或取消默认） */
  | "default_node_disable_blocked"
  /** 试图删除当前默认节点（必须先切换或取消默认） */
  | "default_node_delete_blocked"
  /** 试图把一个不可用的节点设为默认（停用或配置不完整） */
  | "default_node_invalid";

/** 多节点路由错误：调用方应据此返回明确的 HTTP 错误，而不是 404/500。 */
export class StorageNodeError extends Error {
  readonly code: StorageNodeErrorCode;
  readonly nodeId: string | null;
  readonly nodeName: string | null;

  constructor(
    code: StorageNodeErrorCode,
    message: string,
    nodeId: string | null = null,
    nodeName: string | null = null,
  ) {
    super(message);
    this.name = "StorageNodeError";
    this.code = code;
    this.nodeId = nodeId;
    this.nodeName = nodeName;
  }
}

/** 节点判定所需的最小字段集合（与 drizzle 的 StorageNodeRow 结构兼容）。 */
export type NodeLike = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucketName: string;
  isActive: boolean;
  /** 是否为默认节点（新建文件优先落到它）。缺省视为 false。 */
  isDefault?: boolean;
};

/** 环境变量兜底桶是否可用（历史文件 / 未配置任何节点的部署）。 */
export type LegacyStorageConfig = {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucketName: string;
};

/** 节点配置完整性检查：endpoint / key / bucket 缺一不可，否则请求会打到错误的 URL。 */
export function hasCompleteConfig(node: NodeLike): boolean {
  return Boolean(
    node.endpoint?.trim() &&
      node.accessKey?.trim() &&
      node.secretKey?.trim() &&
      node.bucketName?.trim(),
  );
}

/**
 * 解析「读取既有文件」时的存储目标。
 *
 * @param nodeId 文件记录上的 nodeId（可能为空 = 历史数据）
 * @param node  按 nodeId 查到的节点（查不到为 null）
 * @returns kind=node 表示使用该节点；kind=legacy 表示走环境变量兜底桶
 * @throws StorageNodeError nodeId 非空但节点不存在 / 配置不完整时
 */
export function resolveForRead(
  nodeId: string | null | undefined,
  node: NodeLike | null,
): { kind: "node"; node: NodeLike } | { kind: "legacy"; nodeId: null } {
  const id = nodeId?.trim() ? nodeId.trim() : null;

  // 历史数据：没有节点归属，继续用环境变量里的兜底桶，保证老文件可访问
  if (!id) return { kind: "legacy", nodeId: null };

  // 关键不变式：nodeId 非空却查不到节点 → 明确报错，绝不静默回退
  if (!node) {
    throw new StorageNodeError(
      "node_not_found",
      `文件所属存储节点不存在（nodeId=${id}），无法定位存储位置`,
      id,
    );
  }

  if (!hasCompleteConfig(node)) {
    throw new StorageNodeError(
      "node_misconfigured",
      `存储节点「${node.name}」配置不完整（endpoint / access key / secret key / bucket）`,
      node.id,
      node.name,
    );
  }

  return { kind: "node", node };
}

/**
 * 解析「新写入对象」时的存储目标。
 *
 * - 覆盖写既有文件：沿用该文件原本的节点（保持数据同桶，不产生跨桶副本）；
 *   文件原本是历史数据（nodeId 为空）时，仍写回环境变量兜底桶。
 * - 新建文件：有启用节点时在启用节点中选择；一个节点都没配才回退环境变量兜底桶。
 *
 * @param nodes     storage_nodes 表全部节点
 * @param legacy    环境变量兜底桶配置
 * @param opts.existing        本次写入是否落在既有文件上（覆盖写）
 * @param opts.existingNodeId  覆盖写场景下文件原有的 nodeId
 */
export function resolveForWrite(
  nodes: NodeLike[],
  legacy: LegacyStorageConfig,
  opts: { existing: boolean; existingNodeId?: string | null } = { existing: false },
): { kind: "node"; node: NodeLike } | { kind: "legacy"; nodeId: null } {
  const existingId = opts.existing
    ? opts.existingNodeId?.trim() || null
    : null;

  // 覆盖写：文件原本在哪就写回哪，停用节点也允许（否则老文件将永远无法更新）
  if (opts.existing) {
    // 历史数据（无节点归属）：继续写回环境变量兜底桶，避免同一文件跨桶漂移
    if (!existingId) {
      if (!hasLegacyConfig(legacy)) {
        throw new StorageNodeError(
          "storage_not_configured",
          "该文件属于历史数据（无节点归属），但环境变量兜底的 B2 配置不完整",
        );
      }
      return { kind: "legacy", nodeId: null };
    }

    const existing = nodes.find((n) => n.id === existingId);
    if (!existing) {
      throw new StorageNodeError(
        "node_not_found",
        `文件所属存储节点不存在（nodeId=${existingId}），无法定位存储位置`,
        existingId,
      );
    }
    if (!hasCompleteConfig(existing)) {
      throw new StorageNodeError(
        "node_misconfigured",
        `存储节点「${existing.name}」配置不完整（endpoint / access key / secret key / bucket）`,
        existing.id,
        existing.name,
      );
    }
    return { kind: "node", node: existing };
  }

  // 新建文件：默认节点优先（显式配置 > 随机分流）
  const defaults = nodes.filter((n) => n.isDefault);
  if (defaults.length > 1) {
    // 数据库层有部分唯一索引兜底（storage_nodes_single_default）；
    // 应用层仍显式报错，绝不「猜一个」继续写。
    throw new StorageNodeError(
      "default_node_unavailable",
      "存在多个默认节点（数据不一致），请立即修正 storage_nodes.is_default",
      defaults.map((n) => n.id).join(","),
    );
  }
  if (defaults.length === 1) {
    const d = defaults[0];
    if (!d.isActive) {
      throw new StorageNodeError(
        "default_node_unavailable",
        `默认节点「${d.name}」已停用，请先切换或取消默认节点`,
        d.id,
        d.name,
      );
    }
    if (!hasCompleteConfig(d)) {
      throw new StorageNodeError(
        "default_node_unavailable",
        `默认节点「${d.name}」配置不完整（endpoint / access key / secret key / bucket）`,
        d.id,
        d.name,
      );
    }
    return { kind: "node", node: d };
  }

  // 没有默认节点：沿用既有行为 —— 在启用节点中分流
  const active = nodes.filter((n) => n.isActive);
  if (active.length === 0) {
    // 完全没有配置过节点：单节点部署的老形态，允许回退环境变量兜底桶
    if (nodes.length === 0) {
      if (!hasLegacyConfig(legacy)) {
        throw new StorageNodeError(
          "storage_not_configured",
          "未配置任何存储节点，且环境变量兜底的 B2 配置不完整",
        );
      }
      return { kind: "legacy", nodeId: null };
    }
    // 有节点但全部停用：明确拒绝新写入，绝不偷偷写到别的桶
    throw new StorageNodeError(
      "no_active_node",
      "所有存储节点均已停用，无法写入新文件，请先启用至少一个节点",
    );
  }

  const usable = active.filter((n) => hasCompleteConfig(n));
  if (usable.length === 0) {
    throw new StorageNodeError(
      "node_misconfigured",
      "所有启用节点的配置都不完整（endpoint / access key / secret key / bucket）",
    );
  }

  if (usable.length === 1) return { kind: "node", node: usable[0] };

  // 多个启用节点：均匀随机分流，避免流量全部压到某一个节点
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return { kind: "node", node: usable[buf[0] % usable.length] };
}

/** 环境变量兜底桶配置是否完整。 */
export function hasLegacyConfig(legacy: LegacyStorageConfig): boolean {
  return Boolean(
    legacy.endpoint?.trim() &&
      legacy.accessKey?.trim() &&
      legacy.secretKey?.trim() &&
      legacy.bucketName?.trim(),
  );
}

/* ------------------------------------------------------------------ *
 * 默认节点管理规则（纯函数，供 API 层与单元测试共用）
 * ------------------------------------------------------------------ */

/**
 * 把某个节点设为默认是否合法。
 *
 * 规则：**停用节点不能成为默认节点**，**配置不完整的节点也不能**——
 * 否则新写入会落到一个不可用或半配置的桶上。
 */
export function assertCanSetDefault(node: NodeLike): void {
  if (!node.isActive) {
    throw new StorageNodeError(
      "default_node_invalid",
      `节点「${node.name}」处于停用状态，不能设为默认节点（请先启用）`,
      node.id,
      node.name,
    );
  }
  if (!hasCompleteConfig(node)) {
    throw new StorageNodeError(
      "default_node_invalid",
      `节点「${node.name}」配置不完整（endpoint / access key / secret key / bucket），不能设为默认节点`,
      node.id,
      node.name,
    );
  }
}

/** 停用当前默认节点是否合法：默认节点必须先切换或取消默认。 */
export function assertCanDisableNode(node: NodeLike): void {
  if (node.isDefault) {
    throw new StorageNodeError(
      "default_node_disable_blocked",
      `节点「${node.name}」是默认节点，请先把它切换给别的节点或取消默认，再停用`,
      node.id,
      node.name,
    );
  }
}

/** 删除当前默认节点是否合法：默认节点必须先切换或取消默认。 */
export function assertCanDeleteNode(node: NodeLike): void {
  if (node.isDefault) {
    throw new StorageNodeError(
      "default_node_delete_blocked",
      `节点「${node.name}」是默认节点，请先把它切换给别的节点或取消默认，再删除`,
      node.id,
      node.name,
    );
  }
}

/**
 * 「把 targetId 设为默认」的原子写入计划。
 *
 * 返回需要先把 is_default 置 0 的节点 id 列表（不含 target 自身）。
 * 调用方应把这批 UPDATE 与「置 1」放在**同一个 D1 batch**里执行，
 * 配合数据库的部分唯一索引，保证并发切换后仍然**至多一个**默认节点。
 */
export function defaultSwitchPlan(
  nodes: NodeLike[],
  targetId: string,
): { clearIds: string[]; targetId: string } {
  return {
    clearIds: nodes.filter((n) => n.isDefault && n.id !== targetId).map((n) => n.id),
    targetId,
  };
}

/** 当前默认节点（至多一个）。 */
export function currentDefaultNode(nodes: NodeLike[]): NodeLike | null {
  return nodes.find((n) => n.isDefault) ?? null;
}

/** StorageNodeError → HTTP 状态码与机器可读错误码。 */
export function storageErrorStatus(code: StorageNodeErrorCode): {
  status: number;
  error: string;
} {
  switch (code) {
    case "node_not_found":
      return { status: 424, error: "storage_node_missing" };
    case "node_disabled":
      return { status: 409, error: "storage_node_disabled" };
    case "node_misconfigured":
      return { status: 502, error: "storage_node_misconfigured" };
    case "no_active_node":
      return { status: 503, error: "storage_no_active_node" };
    case "storage_not_configured":
      return { status: 503, error: "storage_not_configured" };
    case "default_node_unavailable":
      return { status: 503, error: "storage_default_node_unavailable" };
    case "default_node_disable_blocked":
      return { status: 409, error: "storage_default_node_disable_blocked" };
    case "default_node_delete_blocked":
      return { status: 409, error: "storage_default_node_delete_blocked" };
    case "default_node_invalid":
      return { status: 400, error: "storage_default_node_invalid" };
    default:
      return { status: 500, error: "storage_error" };
  }
}
