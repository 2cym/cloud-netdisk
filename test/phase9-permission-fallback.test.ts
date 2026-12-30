import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hasPermission,
  serializePermissionAssignment,
  sessionPermissionsPayload,
  NO_PERMISSION,
  type Permission,
} from "@/lib/permissions.ts";

/**
 * Phase 9 · 任务 A 缺陷 A-1 的红绿测试。
 *
 * 缺陷：`lib/auth.ts` 两处 `?? serializePermissions([])`（第 71、100 行）以及
 * `lib/permissions.ts` `sessionPermissionsPayload` 的 `raw ?? "[]"`（第 183 行），
 * 在权限数据缺失时落到 `"[]"`，被 `hasPermission()` 读成 `legacy-unset` → 全部权限。
 * 这是客户端侧的 fail-open（与服务端 requirePermission 每次查库形成对比，服务端已安全）。
 *
 * 修复方向：缺失时应使用显式哨兵 `serializePermissionAssignment([])` =
 * `'["__none__"]'`，判为 `explicit-none` → 全部拒绝（fail-closed）。
 *
 * 本文件只测试可直接导入的 `sessionPermissionsPayload`；
 * `lib/auth.ts` 第 71、100 行的同类缺陷已同步以一行代码改正（见提交），
 * 但因 NextAuth 依赖难以单元导入，以代码检查 + 双链路回归兜底。
 */

// ---- 红态（缺陷存在时会失败）：缺失权限应判为 explicit-none，而非 legacy-unset ----
test("A-1 缺失权限时 sessionPermissionsPayload 应落成显式无权限，而非全部权限", () => {
  // 缺陷态：raw 为 null 时返回 "[]" → legacy-unset → 全部权限（fail-open）
  const payload = sessionPermissionsPayload("ops@example.com", null);
  assert.equal(
    payload,
    serializePermissionAssignment([]),
    "缺失权限时应返回显式无权限哨兵，而不是 '[]'（全部权限）",
  );
});

// ---- 细化：生成的哨兵在 hasPermission 里必须全部拒绝 ----
test("A-1 显式无权限哨兵在 hasPermission 里全部拒绝", () => {
  const user = {
    email: "ops@example.com",
    role: "admin",
    permissions: serializePermissionAssignment([]),
  };
  const perms: Permission[] = [
    "manage_users_read",
    "manage_users_write",
    "manage_nodes_read",
    "manage_nodes_write",
    "use_custom_wallpaper",
  ];
  for (const p of perms) {
    assert.equal(hasPermission(user, p), false, `${p} 应被拒绝`);
  }
});

// ---- 护栏：显式的 '[]'（legacy-unset，历史管理员兼容）行为不变 ----
test("A-1 护栏：显式 '[]' 仍按 legacy-unset 处理（向后兼容，零破坏）", () => {
  const payload = sessionPermissionsPayload("ops@example.com", "[]");
  assert.equal(payload, "[]");
  const user = { email: "ops@example.com", role: "admin", permissions: "[]" };
  assert.equal(hasPermission(user, "manage_nodes_write"), true);
});

// NO_PERMISSION 哨兵应等于 '["__none__"]'
test("A-1 NO_PERMISSION 值与序列化一致", () => {
  assert.equal(NO_PERMISSION, "__none__");
  assert.equal(serializePermissionAssignment([]), JSON.stringify([NO_PERMISSION]));
});
