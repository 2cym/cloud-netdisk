# Phase 9 · 运营权限与资源治理专项

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`（phase8 已提交，不再追加）
**生产接触**：0 次（不修改 `main`，不推送，不合并，不部署，不修改真实账号，不消耗 B2 额度）

---

## 一、任务范围

Phase 9 围绕「权限清晰、资源可控、异常安全」展开六项工作：

| 任务 | 内容 | 状态 | 产出 |
|---|---|---|---|
| **A** | 权限模型完整审计（四态模型、fail-open 排查、调用链核对） | ✅ 已审计 | `PERMISSION_AUDIT.md` |
| **B** | `legacy-unset` 存量权限收敛与回滚方案 | ✅ 已设计（未执行） | `LEGACY_PERMISSION_PLAN.md` |
| **C** | B2 值班账号最小权限设计（拆出 `manage_b2_usage`） | ✅ 已设计（未实施） | `B2_SERVICE_ACCOUNT.md` |
| **D** | 下载限额与分享上限计量定义（已实现并测试） | ✅ 已实现 | `DOWNLOAD_LIMITS.md`、`SHARE_LIMITS.md` |
| **E** | 隔离修复 A-1（JWT 缺失权限时的客户端 fail-open） | ✅ 已实现并测试 | `lib/auth.ts`、`lib/permissions.ts`、`test/phase9-permission-fallback.test.ts` |
| — | 交付收尾：README / 测试报告 / 风险登记 / SHA256 清单 | ✅ 本文件等 | `README.md`、`TEST_REPORT.md`、`RISK_REGISTER.md`、`SHA256SUMS.txt` |

## 二、当前状态

- 分支：`docs/phase4-recheck` @ `872b5cf`，工作树有未提交的 A-1 修复 + 新增交付文件。
- `main` = `origin/main` = `ba7ec71`，未动、未推送。
- 类型检查：`tsconfig.json` exit 0，`test/tsconfig.json` exit 0。
- 测试回归（Windows）：300/300 通过，`TYPECHECK_EXIT=0`（`run-windows-recheck.ps1`）。
- 测试回归（Docker 真 Linux）：**环境阻塞**，容器内 `apt-get update` 因代理 `192.168.10.148:7897` 被拒退出 100，无法完成 node 安装与回归。属环境/网络问题，非代码问题。
- A-1 测试：4/4 通过；既有权限语义测试：26/26 通过，向后兼容无破坏。
- 探针实证：`p9-perm-probe.ts` A-1 fail-open 确认（1 个预期差异，见 TEST_REPORT）；`p9-legacy-probe.ts` 18/18 PASS。

## 三、执行说明

### 3.1 运行测试

```powershell
# A-1 修复测试（红绿）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/phase9-permission-fallback.test.ts

# 既有权限语义测试（向后兼容，26 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/phase4-permission-semantics.test.ts

# 探针：A-1 fail-open 实证
node --import ./test/register.mjs .\.audit\phase4\p9-perm-probe.ts

# 探针：legacy-unset 收敛语义实证
node --import ./test/register.mjs .\.audit\phase4\p9-legacy-probe.ts

# 类型检查（主工程）
npx tsc --noEmit -p tsconfig.json

# 类型检查（测试工程）
npx tsc --noEmit -p test/tsconfig.json
```

### 3.2 Windows 全量回归

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-windows-recheck.ps1
```

预期：`# tests 300` / `# pass 300` / `# fail 0` / `TYPECHECK_EXIT=0`。

### 3.3 提交规则（本阶段）

- 提交范围：仅 `docs/phase4-recheck` 分支，不涉及 `main`。
- 提交后**不推送、不合并、不部署、不修改真实账号**，等待下一步指示。
- 不调用真实 B2 写入/删除，不消耗额外 B2 额度。

## 四、证据索引

| 证据 | 路径 |
|---|---|
| 权限模型审计 | `PERMISSION_AUDIT.md` |
| legacy-unset 收敛方案 | `LEGACY_PERMISSION_PLAN.md` |
| B2 值班账号最小权限设计 | `B2_SERVICE_ACCOUNT.md` |
| 下载限额设计 | `DOWNLOAD_LIMITS.md` |
| 分享上限设计 | `SHARE_LIMITS.md` |
| 测试报告（失败测试、修复测试、回归结果） | `TEST_REPORT.md` |
| 风险登记与待决策项 | `RISK_REGISTER.md` |
| SHA256 校验清单 | `SHA256SUMS.txt` |
| A-1 探针实证（30 项断言） | `.audit/phase4/p9-perm-probe.ts` |
| legacy-unset 收敛探针（18 项断言） | `.audit/phase4/p9-legacy-probe.ts` |
| A-1 修复源码 | `lib/auth.ts:72,102`、`lib/permissions.ts:182-183` |
| A-1 红绿测试 | `test/phase9-permission-fallback.test.ts` |
| 四态模型与 hasPermission | `lib/permissions.ts:144-226` |
| 服务端鉴权（每次查库） | `lib/authz.ts` |
| 角色与主管理员 | `lib/roles.ts` |
| 权限列来源迁移 | `drizzle/migrations/0007_mushy_betty_brant.sql` |

## 五、SHA256 校验

所有交付文件的 SHA256 哈希见 `SHA256SUMS.txt`。清单须在**全新检出**上逐项复算可匹配。

---

**完成后暂停，不合并、不推送、不部署、不修改真实账号，等待下一步指示。**
