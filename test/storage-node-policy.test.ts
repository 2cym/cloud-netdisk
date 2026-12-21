/**
 * 节点解析策略的单元测试（纯函数，无 IO）。
 * 覆盖多节点系统最容易出错的判定分支。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  StorageNodeError,
  resolveForRead,
  resolveForWrite,
  hasCompleteConfig,
  hasLegacyConfig,
  storageErrorStatus,
  type LegacyStorageConfig,
  type NodeLike,
} from "../lib/storage-node-policy.ts";

function node(over: Partial<NodeLike> = {}): NodeLike {
  return {
    id: "n1",
    name: "节点1",
    endpoint: "https://s3.example.com",
    region: "us-west-004",
    accessKey: "ak",
    secretKey: "sk",
    bucketName: "bucket",
    isActive: true,
    ...over,
  };
}

const legacy: LegacyStorageConfig = {
  endpoint: "https://legacy.example.com",
  accessKey: "lak",
  secretKey: "lsk",
  bucketName: "legacy-bucket",
};

const emptyLegacy: LegacyStorageConfig = {
  endpoint: "",
  accessKey: "",
  secretKey: "",
  bucketName: "",
};

function expectError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof StorageNodeError, `期望 StorageNodeError，实际 ${err}`);
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`期望抛出 ${code}，但没有抛错`);
}

// ---------------- 配置完整性 ----------------

test("配置完整性：缺 endpoint / key / bucket 任一项都算不完整", () => {
  assert.equal(hasCompleteConfig(node()), true);
  assert.equal(hasCompleteConfig(node({ endpoint: "" })), false);
  assert.equal(hasCompleteConfig(node({ accessKey: "" })), false);
  assert.equal(hasCompleteConfig(node({ secretKey: "" })), false);
  assert.equal(hasCompleteConfig(node({ bucketName: "" })), false);
  assert.equal(hasCompleteConfig(node({ endpoint: "   " })), false);
});

test("环境变量兜底桶配置完整性判定", () => {
  assert.equal(hasLegacyConfig(legacy), true);
  assert.equal(hasLegacyConfig(emptyLegacy), false);
});

// ---------------- 读取路径 ----------------

test("读取：nodeId 为空 → 历史数据，走环境变量兜底桶", () => {
  assert.deepEqual(resolveForRead(null, null), { kind: "legacy", nodeId: null });
  assert.deepEqual(resolveForRead(undefined, null), { kind: "legacy", nodeId: null });
  assert.deepEqual(resolveForRead("", null), { kind: "legacy", nodeId: null });
});

test("读取：nodeId 非空且命中节点 → 使用该节点", () => {
  const r = resolveForRead("n1", node());
  assert.equal(r.kind, "node");
  assert.equal(r.kind === "node" && r.node.id, "n1");
});

test("读取：nodeId 非空但节点不存在 → 明确报错，绝不回退", () => {
  const err = expectError(() => resolveForRead("ghost", null), "node_not_found");
  assert.equal(err.nodeId, "ghost");
});

test("读取：节点存在但配置不完整 → 明确报错", () => {
  expectError(() => resolveForRead("n1", node({ bucketName: "" })), "node_misconfigured");
});

test("读取：停用节点上的文件仍可读（停用只影响新写入）", () => {
  const r = resolveForRead("n1", node({ isActive: false }));
  assert.equal(r.kind, "node");
});

// ---------------- 写入路径 ----------------

test("写入：新建文件只会落到启用节点", () => {
  const nodes = [node({ id: "a", isActive: true }), node({ id: "b", isActive: false })];
  for (let i = 0; i < 20; i++) {
    const r = resolveForWrite(nodes, legacy, { existing: false });
    assert.equal(r.kind, "node");
    assert.equal(r.kind === "node" && r.node.id, "a", "停用节点不得收到新文件");
  }
});

test("写入：多个启用节点时结果始终落在启用节点集合内", () => {
  const nodes = [node({ id: "a" }), node({ id: "b" }), node({ id: "c" })];
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) {
    const r = resolveForWrite(nodes, legacy, { existing: false });
    assert.equal(r.kind, "node");
    seen.add(r.kind === "node" ? r.node.id : "");
  }
  assert.ok(seen.size >= 1 && seen.size <= 3);
  for (const id of seen) assert.ok(["a", "b", "c"].includes(id));
});

test("写入：没有任何节点时回退环境变量兜底桶", () => {
  const r = resolveForWrite([], legacy, { existing: false });
  assert.equal(r.kind, "legacy");
});

test("写入：没有任何节点且兜底配置缺失 → 明确报错", () => {
  expectError(() => resolveForWrite([], emptyLegacy, { existing: false }), "storage_not_configured");
});

test("写入：节点全部停用 → 明确报错，不得偷偷写进兜底桶", () => {
  const nodes = [node({ id: "a", isActive: false }), node({ id: "b", isActive: false })];
  expectError(() => resolveForWrite(nodes, legacy, { existing: false }), "no_active_node");
});

test("写入：启用节点配置全都不完整 → 明确报错", () => {
  const nodes = [node({ id: "a", bucketName: "" })];
  expectError(() => resolveForWrite(nodes, legacy, { existing: false }), "node_misconfigured");
});

test("写入：覆盖写沿用文件原本的节点，即使该节点已停用", () => {
  const nodes = [node({ id: "a", isActive: false }), node({ id: "b", isActive: true })];
  const r = resolveForWrite(nodes, legacy, { existing: true, existingNodeId: "a" });
  assert.equal(r.kind, "node");
  assert.equal(r.kind === "node" && r.node.id, "a");
});

test("写入：覆盖写的原节点已不存在 → 明确报错", () => {
  const nodes = [node({ id: "b" })];
  expectError(
    () => resolveForWrite(nodes, legacy, { existing: true, existingNodeId: "ghost" }),
    "node_not_found",
  );
});

test("写入：覆盖写历史文件（无节点归属）仍留在兜底桶，不跨桶漂移", () => {
  const nodes = [node({ id: "b" })];
  const r = resolveForWrite(nodes, legacy, { existing: true, existingNodeId: null });
  assert.equal(r.kind, "legacy");
});

test("写入：覆盖写历史文件但兜底配置缺失 → 明确报错", () => {
  expectError(
    () => resolveForWrite([], emptyLegacy, { existing: true, existingNodeId: null }),
    "storage_not_configured",
  );
});

// ---------------- 错误码映射 ----------------

test("错误码 → HTTP 状态映射稳定", () => {
  assert.deepEqual(storageErrorStatus("node_not_found"), {
    status: 424,
    error: "storage_node_missing",
  });
  assert.deepEqual(storageErrorStatus("node_disabled"), {
    status: 409,
    error: "storage_node_disabled",
  });
  assert.deepEqual(storageErrorStatus("node_misconfigured"), {
    status: 502,
    error: "storage_node_misconfigured",
  });
  assert.deepEqual(storageErrorStatus("no_active_node"), {
    status: 503,
    error: "storage_no_active_node",
  });
  assert.deepEqual(storageErrorStatus("storage_not_configured"), {
    status: 503,
    error: "storage_not_configured",
  });
});
