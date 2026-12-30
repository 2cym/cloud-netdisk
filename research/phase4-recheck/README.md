# 第四阶段复审交付物索引（README）

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 15 + D1 + Backblaze B2）
**授权**：第四阶段复审修复授权（S-1 + S-6 修复；S-2 单独分析）→ 后续继续修复指令
**修复分支**：`fix/phase4-s1-s6-permissions`（基于 `audit/phase4-integration` @ `8553243`）
—— S-1 / S-6 修复提交 `8fb9168`，S-2 修复提交 `53297fe`（两者在同一分支上依次叠加）
**执行时间**：2026-12-26 13:47 – 14:39 (+08:00)
**性质**：真实执行的修复 + 真实执行的验证；**本轮未执行任何生产操作**

---

# 最终复审结论：`READY_FOR_ISOLATED_PREPRODUCTION`

> 第四阶段审计认定的**全部三个问题均已处置**：
> - **S-1**：`POST /api/admin/usage/class-b` 的权限从只读改为写权限（生产代码 **1 个功能行**）；
> - **S-6**：鉴权测试替身可切换 6 种角色，新增 18 个用例，**401/403 拒绝分支被真实执行**；
> - **S-2**：权限语义收敛为**四态模型**（legacy-unset / explicit-none / granted / invalid），
>   三条静默提权路径全部在代码层关闭，界面显示与后端执行恢复一致。
>
> **此结论仅表示「具备进入隔离预生产验证的条件」**，
> **不代表**允许生产部署、生产迁移、合并 `main`、推送分支或开启生产 `B2_USAGE_TRACKING`。
>
> **唯一遗留项（不阻塞）**：存量从未配置过权限的管理员账号仍按「全部权限」对待，
> 需主管理员在界面上逐个保存一次即收敛（清单见 `S2_FIX_IMPLEMENTATION_REPORT.md` §7）。
> 这是**刻意的零破坏选择**——直接改判会让所有历史管理员集体失权。

---

## 交付清单

| # | 文件 | 内容 | 状态 |
|---|---|---|---|
| 1 | `README.md` | 本文件，索引与结论 | — |
| 2 | `S1_S6_FIX_RECHECK_REPORT.md` | S-1 / S-6 复审主报告：权限矩阵、修复、测试实现、红绿证据、双链路回归、变更清单、核对项 | ✅ |
| 3 | `S2_PERMISSION_FAIL_OPEN_ANALYSIS.md` | S-2 **修复前**的独立风险分析（实测行为矩阵、可利用性判定、三步法建议） | ✅ 已存档 |
| 4 | `S2_FIX_IMPLEMENTATION_REPORT.md` | S-2 **修复实施**报告：四态模型、变更清单、三个关键设计决策、路径关闭情况、红绿证据、回归、兼容性影响、**存量盘点清单** | ⭐ |
| 5 | `SHA256SUMS.txt` | 完整性校验清单（已逐项复算） | ✅ |

---

## 关键数字

| 指标 | 值 | 来源 |
|---|---|---|
| 生产代码功能改动 | S-1：**1 行**；S-2：8 个文件 +275 / −42 | `git show --numstat` |
| 新增测试 | **44 例**（S-6 鉴权矩阵 18 + S-2 权限语义 26） | `test/phase4-permission-auth.test.ts`、`test/phase4-permission-semantics.test.ts` |
| 红测（S-1 缺陷态） | 18 例中恰好 **3 例失败**（POST 用例 2、3 + 静态护栏） | `.audit/phase4/s1-red-green-verification.log` |
| 红测（S-2 缺陷态） | 26 例中 **9 例失败**（B3、B4、D1、E1、E2、E3、F2、G1、G2）；14:38:39 在**最终状态**上复跑，失败集完全一致 | `.audit/phase4/s2-red-green-verification.log` |
| 绿测 | S-1 **18/18**、S-2 **26/26**；两份日志均含「文件逐字还原」校验 | 同上 |
| Windows 全量回归 | **216/216**，`TYPECHECK_EXIT=0`，`TEST_EXIT=0`，`# skipped 0`（14:33:18，最终状态复跑） | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | **216/216**，`NPM_CI/TYPECHECK/TEST/NEXT_BUILD/OPENNEXT_EXIT=0`（14:38:28，最终状态复跑） | `.audit/phase4/recheck-linux-integration.log` |
| 迁移 / 快照链 / `_journal.json` | **零改动**；链 15 条 0 断链；`generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |
| 下载核心相关文件 | **零 diff** | `git diff --stat` |
| SHA256 清单 | **35 项**逐项复算 `checked=35 mismatch=0 missing=0`；**全新检出复验：入库 20 项全部一致（mismatch=0）、21 个受覆盖文件 CRLF 计数全为 0**；15 个 `.audit/` 原始证据按设计不入库 | `research/phase4-recheck/SHA256SUMS.txt` |
| B2 额度消耗 | **0 字节 / 0 次 Class B / 0 个对象删除** | — |
| 生产环境接触 | **0 次** | — |

---

## 变更面

```
# S-1 / S-6（提交 8fb9168）
 app/api/admin/usage/class-b/route.ts |  12 +-
 test/class-b-monitor.test.ts         |   6 +-     ← 仅用例改名（断言未变）
 test/helpers/auth-session.ts         | 153 ++++++ ← 新增：可切换角色鉴权替身
 test/phase4-combined.test.ts         |   6 +-     ← 仅用例改名（断言未变）
 test/phase4-permission-auth.test.ts  | 314 ++++++ ← 新增：18 例鉴权矩阵

# S-2（权限语义收敛）  提交 53297fe
 app/admin/users/page.tsx                      |  58 ++++--  (58/4)
 app/api/admin/users/[id]/permissions/route.ts |  21 +---   (21/4)
 app/api/admin/users/[id]/route.ts             |  50 ++-    (50/1)
 app/api/admin/users/route.ts                  |   4 +-     (4/1)
 app/settings/page.tsx                         |  12 ++-    (12/7)
 lib/auth.ts                                   |   7 ++--   (7/11)
 lib/permissions.ts                            | 117 +++++-- (117/8)
 lib/wallpaper.tsx                             |   6 +-     (6/6)
 test/helpers/auth-session.ts                  |  23 ++-    (23/1)  ← 新增 actAsUserId
 test/phase4-permission-semantics.test.ts      | 484 ++++++ (484/0)  ← 新增 26 例

# 仓库级配套变更（提交 6353ab3）：行尾锁定，保证 SHA256 清单可复算
 .gitattributes                                |  24 ++++++ ← 把清单覆盖的 12 个源文件钉死 LF
```

**未新增权限项，未改动 RBAC 表结构，未改动任何其它路由。**

---

## Git 状态

```
分支                              提交        状态
main                             ba7ec71     未动 ✅   origin/main 同为 ba7ec71，未推送 ✅
audit/phase4-integration          8553243     未动
fix/phase4-s1-s6-permissions      本轮最终提交  与 docs/phase4-recheck 同指；本地分支，未推送 ✅
docs/phase4-recheck               本轮最终提交  复审报告 + SHA256 清单
docs/phase4-research              7559aa6     第四阶段 14 份审计报告
```

本轮代码改动共 3 个提交（内容此后不再变化）：

| 提交 | 内容 |
|---|---|
| `8fb9168` | S-1（Class B POST 权限）+ S-6（鉴权替身与 18 例矩阵） |
| `53297fe` | S-2 权限语义四态模型 + 26 例语义测试 |
| `6353ab3` | 根 `.gitattributes` 行尾锁定（清单可复算的前提） |

工作树状态见提交记录。**未合并 main、未推送、未创建 PR、未执行任何生产操作。**

---

## 模块状态一览

状态取值：`implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`

| 模块 | 状态 |
|---|---|
| S-1 权限修复 | `integration_tested` |
| S-6 鉴权拒绝路径覆盖 | `integration_tested` |
| S-2 权限语义收敛 | `integration_tested` |
| 客户端与服务端判定同源 | `integration_tested` |
| 联合迁移 | `integration_tested` |
| 下载核心 | `integration_tested` |
| 存量账号收敛 | `not_run`（需主管理员逐账号确认，属人工操作） |
| 生产环境 | `not_run` |
| 端到端（真实 Worker + D1 + B2） | `not_run` |

> **本轮无任何模块达到 `production_verified`** —— 本轮未做任何生产操作，状态标注是准确的。

---

## 进入隔离预生产前仍需完成

| # | 事项 | 阻塞性 |
|---|---|---|
| 1 | **确认 B2 SOP 值班角色权限**：官方读数录入现需 `manage_nodes_write`（或主管理员） | 本轮新增要求 |
| 2 | **存量管理员账号权限收敛**：按 `S2_FIX_IMPLEMENTATION_REPORT.md` §7 的清单在界面上逐个保存 | 不阻塞，但建议尽快做 |
| 3 | 正式合并时采用重新生成的 `0014_supreme_random.sql`（合并阶段，非本轮） | 合并阶段 |
| 4 | 更新第三阶段文档中的旧 0014 文件名引用（合并阶段，非本轮） | 合并阶段 |

---

## 复核入口

```powershell
cd F:\cloud
git checkout fix/phase4-s1-s6-permissions
git log --oneline -3

# 单跑两个鉴权测试文件（18 + 26 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/phase4-permission-auth.test.ts
node --experimental-test-module-mocks --import ./test/register.mjs --test test/phase4-permission-semantics.test.ts

# 两轮红绿验证（会临时改回缺陷态再自动还原）
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-red-green.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-s2-red-green.ps1

# 全量回归
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-windows-recheck.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-linux-recheck.ps1

# 迁移链复核
node .audit\phase4\verify-snapshot-chain.cjs
npx drizzle-kit generate

# 清单可复算性复验（全新检出）
git worktree add --detach F:\cloud-wt-verify docs/phase4-recheck
#   → 在 F:\cloud-wt-verify 下逐项比对 SHA256SUMS.txt
#   → 实测：入库 20 项全部一致（mismatch=0），21 个受覆盖文件 CRLF 计数全为 0
git worktree remove --force F:\cloud-wt-verify
```

---

## 三条硬性约束的落实

| 约束 | 落实 |
|---|---|
| 不合并 / 不推送 / 不建 PR | ✅ 修复在独立本地分支 `fix/phase4-s1-s6-permissions` |
| 不碰生产 | ✅ 迁移、部署、节点、默认节点、埋点开关、D1 读写、Cloudflare 写操作**全部未执行**；B2 额度消耗 0 |
| 不扩大修改范围 | ✅ S-1 = 1 行；S-2 = 8 个文件且全部与权限语义直接相关；**未触碰下载核心、迁移链、RBAC 表结构** |

