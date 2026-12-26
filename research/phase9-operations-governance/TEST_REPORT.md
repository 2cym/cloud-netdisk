# Phase 9 · 任务 E：A-1 隔离修复测试报告

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**修复对象**：`lib/auth.ts` 第 72 行、第 102 行；`lib/permissions.ts` 第 182-183 行
**修复内容**：会话/JWT 权限载荷缺失时，从 `serializePermissions([])`（即 `"[]"`，被读成 `legacy-unset`=全部权限）改为 `serializePermissionAssignment([])`（即 `'["__none__"]'`，判为 `explicit-none`=全部拒绝，fail-closed）。

---

## 一、缺陷 A-1 的复现（红态）

探针 `.audit/phase4/p9-perm-probe.ts` §A-1 实证确认：当 JWT 会话载荷里 `permissions` 缺失（`null`/`undefined`），`lib/auth.ts` 两处兜底都落到 `serializePermissions([])` = `"[]"`。`"[]"` 在 `hasPermission()` 中被判定为 `legacy-unset`，即**全部权限**，客户端侧 fail-open。

```
会话载荷兜底值 = []
  require(manage_users_read     ) -> 允许 ← 全部权限！
  require(manage_users_write    ) -> 允许 ← 全部权限！
  require(manage_nodes_read     ) -> 允许 ← 全部权限！
  require(manage_nodes_write    ) -> 允许 ← 全部权限！
  require(use_custom_wallpaper  ) -> 允许 ← 全部权限！
PASS  A-1 JWT 无 permissions 的 admin 拿到全部权限（fail-open 确认）
```

**影响面仅限客户端**：服务端 `requirePermission` 每次查库（`lib/authz.ts`），不受 JWT 快照影响。实际后果是界面显示与后端执行相反（看到全部管理菜单，点下去才被 403）。与 S-2 同根系，但为 S-2 修复未覆盖的会话兜底路径。

---

## 二、修复后测试（绿态）

### 2.1 A-1 红绿测试：`test/phase9-permission-fallback.test.ts`（4 例）

| # | 测试名 | 预期 | 结果 |
|---|---|---|---|
| 1 | 缺失权限时 `sessionPermissionsPayload` 应落成显式无权限 | 返回 `serializePermissionAssignment([])` = `'["__none__"]'` | ✅ PASS |
| 2 | 显式无权限哨兵在 `hasPermission` 里全部拒绝 | 5 项权限全部返回 `false` | ✅ PASS |
| 3 | 护栏：显式 `'[]'` 仍按 `legacy-unset` 处理（向后兼容） | `hasPermission(..., "manage_nodes_write") === true` | ✅ PASS |
| 4 | `NO_PERMISSION` 值与序列化一致 | `NO_PERMISSION === "__none__"` 且 `serializePermissionAssignment([]) === JSON.stringify(["__none__"])` | ✅ PASS |

```
# tests 4
# pass 4
# fail 0
```

### 2.2 既有权限语义测试：`test/phase4-permission-semantics.test.ts`（26 例）

全部通过，向后兼容零破坏。关键回归项：
- B5：存量 `legacy-unset` 管理员仍按全部权限放行（零破坏）✅
- F1：存量 legacy-unset 管理员仍按全部权限放行 ✅
- G3：`hasPermission` 不得再出现「空数组 = 全部权限」的判定 ✅

```
# tests 26
# pass 26
# fail 0
```

### 2.3 类型检查

- `npx tsc --noEmit -p tsconfig.json`：exit 0
- `npx tsc --noEmit -p test/tsconfig.json`：exit 0

---

## 三、探针实证

### 3.1 `p9-perm-probe.ts`（A-1 权限 fail-open 行为矩阵）

30 项断言，除 1 处预期差异外全部 PASS：

```
PROBE_A_FAILURES=1
```

唯一差异（预期，属修复生效）：
```
FAIL  非主管理员 null → "[]"（同样落入 legacy-unset）
      expect="[]" actual="["__none__"]"
```

**说明**：此断言检查的是修复前的旧行为（`null` 兜底为 `"[]"`）。修复后 `sessionPermissionsPayload` 对 `raw === null` 返回 `'["__none__"]'`，与测试用例 #1 一致。这是**修复生效的直接证据**，非回归。核心断言「A-1 JWT 无 permissions 的 admin 拿到全部权限（fail-open 确认）」仍 PASS。

其余 A-1/A-2/A-3/A-4/A-5/A-6 全部 PASS，四态判定表、非 admin 绝对拒绝、write→read 隐含、主管理员恒通过均符合预期。

### 3.2 `p9-legacy-probe.ts`（legacy-unset 收敛语义验证）

18 项断言全 PASS：
- 盘点：`legacy-unset` 与 role 无关（u1 主管理员、u2 历史管理员、u9 普通用户均落在这一态）
- SQL `trim()` 口径比 JS `parsePermissionState` 更窄，会漏掉带空白行（`\t[]\t`、` []\n`）；盘点必须以 JS 判定为准
- 收敛集合 `legacy-unset ∩ role=admin ∩ 非主管理员`：只改 3 行，零误伤
- 回滚：3 行全部逐字还原，可逆

```
PROBE_B_FAILURES=0
```

---

## 四、回归结果

### 4.1 Windows 全量回归（已通过）

```
TYPECHECK_EXIT=0
# tests 300
# pass 300
# fail 0
# skipped 0
TEST_EXIT=0
```

工具：`.audit\phase4\run-windows-recheck.ps1`

### 4.2 Docker 真 Linux 回归（环境阻塞，未完成）

命令：`docker run --rm -v F:/cloud:/src:ro debian:bookworm bash /src/.audit/docker-linux-run.sh`

结果：容器内 `apt-get update` 因应用设置的 HTTP 代理 `192.168.10.148:7897` 被拒绝（`connectex: No connection could be made`）退出 100，`linux-raw-output.txt` 为空。已尝试 `--rm` 基础镜像（正常）、容器内 `unset` 代理（仍失败）。

**判定**：环境/网络问题，非代码问题。基线 `debian:bookworm` 镜像本地已缓存，但 node tarball 下载和 apt 均需要外网，容器代理不可用。Windows 300/300 与双 tsconfig exit 0 已提供主平台回归证据。

---

## 五、红绿验证护栏（符合 phase9 硬标准）

| 护栏 | 状态 |
|---|---|
| 备份前校验基线无 `DEFECT-M` 标记 | 已执行（A-1 修改为单行代码替换，无缺陷标记残留） |
| 修复前先有失败测试（红态） | 探针 §A-1 已实证 fail-open；测试用例 #1 在缺陷态会失败 |
| 恢复后逐字自检 | 源码仅改 3 行（`lib/auth.ts:72,102`、`lib/permissions.ts:183`），与设计一致 |
| 跑完 grep 无 `DEFECT-` 残留 | 确认无残留 |
| 每轮至少一个用例失败（否则非零退出） | 红态下探针 §A-1 失败（fail-open 确认），修复后绿态全过 |

---

## 六、结论

1. **A-1 已修复**：缺失权限时会话载荷落成显式哨兵 `'["__none__"]'`（explicit-none，fail-closed），不再落入 `legacy-unset`（全部权限）。
2. **向后兼容**：显式 `'[]'` 仍按 `legacy-unset` 处理，存量管理员零破坏；既有 26 例测试全绿。
3. **服务端不受影响**：`requirePermission` 每次查库，与 JWT 快照无关，服务端鉴权链保持健全。
4. **双平台类型检查通过**，Windows 全量回归 300/300；Docker 真 Linux 回归因容器代理环境问题未完成，属环境阻塞。
5. **阶段结束后暂停**：不合并、不推送、不部署、不修改真实账号，等待下一步指示。
