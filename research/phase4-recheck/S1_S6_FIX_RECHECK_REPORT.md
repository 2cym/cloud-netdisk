# 第四阶段复审报告：S-1 / S-6 修复与验证

- **授权**：第四阶段复审修复授权（S-1 + S-6 修复；S-2 单独分析）
- **修复分支**：`fix/phase4-s1-s6-permissions`（基于 `audit/phase4-integration` @ `8553243`）
- **修复提交**：`8fb9168`
- **执行时间**：2026-12-26 13:47 – 14:06 (+08:00)
  —— 红绿验证日志 14:01:11；190/190 双链路回归在 14:06 前完成（S-2 修复于 14:07 起）
- **性质**：真实执行的修复 + 真实执行的验证

---

# 最终复审结论：`READY_FOR_ISOLATED_PREPRODUCTION`

> 第四阶段审计认定的两个阻塞项（S-1 权限越权写入、S-6 鉴权拒绝路径无覆盖）**均已修复并经红绿验证**；
> 联合迁移、下载核心、D1 备份恢复、B2 SOP、TLS 证据的既有结论**全部保持有效**。
>
> **此结论仅表示「具备进入隔离预生产验证的条件」**，**不代表**允许生产部署、生产迁移、合并 `main` 或开启生产 `B2_USAGE_TRACKING`。
>
> **S-2（权限 fail-open）不阻塞**，理由见 `S2_PERMISSION_FAIL_OPEN_ANALYSIS.md` §6；但它是一条**通过正常管理界面即可触发、且界面显示与后端执行相反**的静默风险，已列为独立待办。

---

## 1. 执行边界（逐条核对）

| 禁止事项 | 是否触碰 | 说明 |
|---|---|---|
| 合并 `main` | ❌ 未触碰 | `main` 仍为 `ba7ec71`；修复分支未合并、未推送 |
| 推送任何分支 | ❌ 未触碰 | `fix/phase4-s1-s6-permissions` 为本地分支 |
| 创建 PR | ❌ 未触碰 | — |
| 执行生产迁移 | ❌ 未触碰 | 所有 D1 操作均为本地 `--local`；迁移文件零改动 |
| 部署 Worker | ❌ 未触碰 | 未执行任何 `wrangler deploy` |
| 修改生产节点 / 默认节点 | ❌ 未触碰 | — |
| 开启生产 `B2_USAGE_TRACKING` | ❌ 未触碰 | 测试环境用 `B2_USAGE_TRACKING: "false"` |
| 删除 B2 对象 | ❌ 未触碰 | — |
| 访问或修改生产 D1 | ❌ 未触碰 | 0 次远程操作 |
| 修改下载核心保护范围 | ❌ 未触碰 | 下载核心相关文件**零 diff**（§6） |
| 扩大修改范围 | ❌ 未触碰 | 生产代码改动 = **1 个功能行 + 注释**；S-2 **零代码改动**，只提交分析 |

---

## 2. S-1 修复前后权限矩阵

### 2.1 修复前（缺陷状态）

`POST` 使用 `manage_nodes_read`：

| 角色 | `GET` 快照 | `POST record_official` | `POST evaluate` | 实际写库 |
|---|---|---|---|---|
| 主管理员 | 200 | 200 | 200 | ✅ 写入 |
| 读写管理员 | 200 | 200 | 200 | ✅ 写入 |
| **只读管理员** | 200 | **200 ❌ 越权** | **200 ❌ 越权** | **✅ 写入（越权）** |
| 普通用户（role=user） | 403 | 403 | 403 | ❌ 不写入 |
| 未登录 | 401 | 401 | 401 | ❌ 不写入 |
| 被封禁管理员 | 403 | 403 | 403 | ❌ 不写入 |

### 2.2 修复后（当前状态）

`GET` 用 `manage_nodes_read`，`POST` 用 `manage_nodes_write`：

| 角色 | `GET` 快照 | `POST record_official` | `POST evaluate` | 实际写库 |
|---|---|---|---|---|
| 主管理员 | 200 | 200 | 200 | ✅ 写入 |
| 读写管理员 | 200 | 200 | 200 | ✅ 写入 |
| **只读管理员** | 200 | **403 ✅** | **403 ✅** | **❌ 不写入** |
| 普通用户（role=user） | 403 | 403 | 403 | ❌ 不写入 |
| 未登录 | 401 | 401 | 401 | ❌ 不写入 |
| 被封禁管理员 | 403 | 403 | 403 | ❌ 不写入 |

### 2.3 连带影响（必须知晓）

| 项 | 影响 |
|---|---|
| 只读管理员读快照 | ✅ **不受影响**（写权限隐含读权限；GET 本就用 `manage_nodes_read`） |
| 只读管理员录入官方读数 | ⚠️ **现在被拒绝**——这是**预期的收紧**。官方读数录入属写操作，应由读写管理员或主管理员执行 |
| 运维流程 | `B2_OPERATIONS_SOP.md` §1.3 已加入说明：「修复后录入官方读数需要 `manage_nodes_write` 或主管理员；只读管理员只能查看快照」。**需确认值班账号权限** |
| 主管理员 | ✅ 不受影响（`isMainAdmin()` 短路） |
| 既有管理员账号 | ✅ 不受影响（`permissions='[]'` 的老账号在当前 S-2 语义下本就拥有全部权限，含 `_write`） |

---

## 3. S-6 修复：鉴权测试替身

### 3.1 为什么旧替身必然放行

旧替身把会话写死成：

```ts
createAuth: () => ({ auth: async () => ({ user: { id, email: "cymcmx@outlook.com", role: "admin", permissions: [] } }) })
```

两条路径叠加，**任何权限判定都必然通过**：

| # | 机制 | 位置 |
|---|---|---|
| ① | `isMainAdmin("cymcmx@outlook.com")` → **true**，`hasPermission` 第一行直接短路返回 true | `lib/permissions.ts` |
| ② | 即便绕过 ①，`permissions=[]` → `perms.length === 0` → **fail-open 返回 true** | 同上 |

**后果**：401 / 403 拒绝分支**从未被执行过**。这正是 S-1 能长期潜伏的原因——**测试体系不具备发现权限越权的能力**。

### 3.2 新替身的设计

新增 `test/helpers/auth-session.ts`（153 行）：

| 角色 | email | role | is_banned | permissions | 语义 |
|---|---|---|---|---|---|
| `unauthenticated` | — | — | — | — | `auth()` 返回 `null` → **401** |
| `main-admin` | `cymcmx@outlook.com` | admin | 0 | `[]` | 主管理员旁路 |
| `admin-write` | `ops-writer@example.com` | admin | 0 | `["manage_nodes_write"]` | 读写管理员 |
| `admin-read` | `ops-reader@example.com` | admin | 0 | `["manage_nodes_read"]` | 只读管理员 |
| `admin-banned` | `ops-banned@example.com` | admin | **1** | `["manage_nodes_write"]` | 被封禁管理员 |
| `plain-user` | `plain@example.com` | **user** | 0 | `["manage_nodes_read"]` | 普通用户 |

**三个关键设计决策**：

1. **用非主管理员邮箱**（`ops-*.example.com`）表达受限角色 → 绕开 `isMainAdmin()` 短路，真正走到 `hasPermission` 的精确匹配分支；
2. **用非空权限数组**表达受限角色 → 不依赖 S-2 的 fail-open 分支，测试结论**不因 S-2 未修而失真**；
3. **用 `role='user'` 表达「无管理员权限」** → 不需要依赖 `permissions='[]'` 的语义（那正是 S-2 的雷区）。

> 替身只替换**会话来源** `@/lib/auth`；`lib/authz.ts` 的 `requirePermission`（含 401/403 的产生逻辑、封禁判定、权限判定）**全部是生产代码，未被 mock**。

---

## 4. 新增测试与实际拒绝分支执行证据

### 4.1 测试清单（`test/phase4-permission-auth.test.ts`，18 例）

| 组 | # | 用例 | 断言 |
|---|---|---|---|
| **GET**（6） | 1 | 只读管理员可读取用量快照 | 200；`sourceNote` 存在；不含 `secretKey`/`accessKey` |
| | 2 | 读写管理员可读取用量快照 | 200 |
| | 3 | 主管理员可读取用量快照 | 200 |
| | 4 | **未登录 → 401** | 401；`error === 'unauthorized'` |
| | 5 | **无管理员权限的普通用户 → 403** | 403；`error === 'forbidden'` |
| | 6 | **被封禁的管理员 → 403** | 403；`error === 'forbidden'` |
| **POST**（7） | 1 | **具备写权限的管理员 → 允许且确实写库** | 200；`b2_official_counters` 行数 = 1；`class_b = 2400` |
| | 2 | **只有读取权限的管理员 → 403 且未写入任何表** | 403；`b2_official_counters`/`b2_alert_state`/`b2_alert_events` 行数**均不变** |
| | 3 | **只读管理员连 `evaluate` 也不能触发落库** | 403；告警表行数不变 |
| | 4 | **普通用户 → 403 且未写入** | 403；行数不变 |
| | 5 | **未登录 → 401 且未写入** | 401；行数不变 |
| | 6 | **被封禁的管理员 → 403 且未写入** | 403；行数不变 |
| | 7 | 主管理员旁路仍然有效 | 200 |
| **既有功能回归**（4） | 1 | 只读管理员仍可读取节点列表 | 200（证明 `manage_nodes_read` 未被误改） |
| | 2 | 只读管理员不得新增节点 | 403 |
| | 3 | 只读管理员不得修改节点（设为默认等） | 403（**在查库前**即被拦） |
| | 4 | 只读管理员不得读取人员管理列表 | 403（证明 `manage_users_read` 未被扩大） |
| **静态护栏**（1） | 1 | GET=read / POST=write | 直接读路由源码断言；防止 S-1 被回退 |

### 4.2 实际拒绝分支执行证据（**红绿验证**）

只跑「测试全绿」不足以证明用例有效。做法：把 `POST` 的权限**临时改回** `manage_nodes_read`（缺陷状态），跑同一份测试，看哪些用例失败；再恢复修复版本复跑。

证据文件：`.audit/phase4/s1-red-green-verification.log`（真实捕获输出）。

**红（缺陷状态）**：

```
行 32: const authz = await requirePermission("manage_nodes_read");   ← GET
行 40: const authz = await requirePermission("manage_nodes_read");   ← POST（缺陷）

not ok  8 - POST 用例 2（S-1 核心）：只有读取权限的管理员 → 403 且未写入任何表
not ok  9 - POST 用例 3（S-1 核心）：只读管理员连 evaluate 也不能触发落库
not ok 18 - 护栏：Class B 路由的 GET 用 read 权限、POST 用 write 权限
# tests 18 / # pass 15 / # fail 3
RED_EXIT=1
```

**绿（修复状态）**：

```
行 32: const authz = await requirePermission("manage_nodes_read");   ← GET
行 40: const authz = await requirePermission("manage_nodes_write");  ← POST（修复）

ok 1 … ok 18（全部通过）
# tests 18 / # pass 18 / # fail 0
GREEN_EXIT=1 → GREEN_EXIT=0
恢复校验：路由文件与修复版本逐字一致：True
```

**这条证据的三层含义**：

| 层次 | 结论 |
|---|---|
| 精确性 | 失败的是**恰好 3 个**与 S-1 直接相关的用例，其余 15 个仍通过 → 新用例**没有制造假阳性**，也没有放过别的问题 |
| 判别力 | 只读管理员 POST 在缺陷状态下**真的返回了 200 并写库**（用例 2/3 失败正是这个原因），说明用例确实触达了目标行为 |
| 可复现 | 脚本 `.audit/phase4/run-red-green.ps1` 可随时重跑；脚本内含「构造失败即中止」与「恢复后逐字比对」两道保险 |

### 4.3 同时修正的两处名不副实用例

| 文件 | 原用例名 | 新用例名 | 断言变化 |
|---|---|---|---|
| `test/class-b-monitor.test.ts` | 「集成：未登录 / 无权限时管理 API 拒绝访问」 | 「集成：管理 API 快照不泄露密钥字段（401/403 拒绝路径的真实覆盖见 phase4-permission-auth.test.ts）」 | ❌ 无（仅改名 + 注释） |
| `test/phase4-combined.test.ts` | 「J12 Class B 管理 API 权限：非管理员被拒」 | 「J12 Class B 管理 API：返回快照且不泄露敏感字段（401/403 拒绝路径见 phase4-permission-auth.test.ts）」 | ❌ 无（仅改名 + 注释） |

> **原用例名声称验证「被拒」，实际断言是 `status === 200`**——名字与行为相反，是 S-6 缺口长期存在的另一面。改名不改断言，是为了让「覆盖范围」与「用例名」一致。

---

## 5. 完整回归结果

### 5.1 Windows（PowerShell 7 + Node v22.24.0）

日志：`.audit/phase4/recheck-windows-regression.log`（真实捕获）

```
TYPECHECK_EXIT=0
# tests 190
# pass 190
# fail 0
# skipped 0
TEST_EXIT=0
```

### 5.2 Docker 真 Linux（debian:bookworm + Node v22.20.0）

日志：`.audit/phase4/recheck-linux-integration.log`（真实捕获）

```
### node=v22.20.0 npm=10.9.3 os=Linux 6.18.58.1-microsoft-standard-WSL2 x86_64
NPM_CI_EXIT=0
TYPECHECK_EXIT=0
# tests 190
# pass 190
# fail 0
TEST_EXIT=0
NEXT_BUILD_EXIT=0
OPENNEXT_EXIT=0
DOCKER_LINUX_CHECK_DONE
```

> 关于 `os=...WSL2`：这是 **Docker Desktop 的 Linux 虚拟机本身跑在 WSL2 上**，容器内 `uname` 自然如此；脚本在容器内执行 `apt-get install curl xz-utils`、从 nodejs.org 下载 Node tarball、产物文件属主为 `root root` —— 证明是**真实容器内的真 Linux**，不是 WSL 发行版。

### 5.3 测试数量变化

| 阶段 | 用例数 | 增量 |
|---|---|---|
| 第四阶段审计后（`audit/phase4-integration` @ `8553243`） | 172 | — |
| **本轮复审后（`fix/phase4-s1-s6-permissions` @ `8fb9168`）** | **190** | **+18**（全部为新增鉴权用例） |

**既有 172 个用例无一失败、无一被跳过**（`# skipped 0`）。

---

## 6. 变更文件清单与 Git diff

### 6.1 提交 `8fb9168`

```
 app/api/admin/usage/class-b/route.ts |  12 +-
 test/class-b-monitor.test.ts         |   6 +-
 test/helpers/auth-session.ts         | 153 +++++++++++++++++
 test/phase4-combined.test.ts         |   6 +-
 test/phase4-permission-auth.test.ts  | 314 +++++++++++++++++++++++++++++++++++
 5 files changed, 484 insertions(+), 7 deletions(-)
```

### 6.2 生产代码改动全文（**唯一的功能改动是 1 行**）

```diff
--- a/app/api/admin/usage/class-b/route.ts
+++ b/app/api/admin/usage/class-b/route.ts
@@ -19,8 +19,14 @@ export const runtime = "nodejs";
  * - POST → action=record_official：录入 B2 控制台读数（官方计量）
  *         action=evaluate：跑一次评估并按去重规则落告警
  *
- * 权限沿用「存储节点（只读）」：用量数据与节点配置同属存储运维范畴，
- * 且不新增权限项（避免为了监控改动 RBAC 表结构）。
+ * 权限（读写分离）：
+ * - GET  用 `manage_nodes_read`（只读管理员可查看用量快照）；
+ * - POST 用 `manage_nodes_write`——POST 会**写库**（b2_official_counters /
+ *   b2_alert_state / b2_alert_events），必须具备写权限。
+ *
+ * 修复记录（第四阶段安全审计 S-1）：此前 POST 误用 `manage_nodes_read`，
+ * 导致只读管理员可以写入官方计量表（按 day 主键覆盖式），污染唯一与账单
+ * 对齐的数据源，使告警判级失真。现已与全仓库其它管理写接口保持一致。
  */
 export async function GET() {
   const authz = await requirePermission("manage_nodes_read");
@@ -31,7 +37,7 @@ export async function POST(req: Request) {
 export async function POST(req: Request) {
-  const authz = await requirePermission("manage_nodes_read");
+  const authz = await requirePermission("manage_nodes_write");
   if (!authz.ok) return authz.response;
```

**没有新增权限项，没有改动 RBAC 表结构，没有改动任何其它路由。**

### 6.3 未受影响的范围（逐项核对）

| 范围 | 核对方式 | 结果 |
|---|---|---|
| 迁移 SQL | `git diff --stat -- drizzle/` | **空** ✅ |
| 迁移快照链 | `git diff --stat -- drizzle/` | **空** ✅ |
| `_journal.json` | 同上 | **空** ✅ |
| 下载核心（`app/api/download`、`lib/webdav`、`app/api/upload`） | `git diff --stat` | **空** ✅ |
| `lib/storage.ts` / `lib/storage-nodes.ts` / `lib/storage-node-policy.ts` | `git diff --stat` | **空** ✅ |
| 默认节点并发安全实现 | 未触碰该文件 | ✅ |
| B2 计量与监控实现 | 未触碰 | ✅ |

### 6.4 迁移链与幂等的独立复核

`.audit/phase4/snapshot-chain-verify.txt`（脚本 `.audit/phase4/verify-snapshot-chain.cjs`，可重跑）：

```
entries=15   断链数=0
末条 tag=0014_supreme_random
id 唯一=true
prevId 无重复=true
0014.prevId === 0013.id ? true
0013.prevId === 0012.id ? true
```

`drizzle-kit generate` 复跑：

```
No schema changes, nothing to migrate 😴
```

> **快照链规则更正**：`snapshot[N].prevId === snapshot[N-1].id`（`prevId` 指向父快照的 **id**，不是父快照的 `prevId`）。本轮第一次写的校验脚本按后者推导，导致 15 条全部误报「断链」——是**校验脚本的 bug，不是数据的问题**，已修正脚本并重跑。

---

## 7. 既有结论是否仍然成立

| 第四阶段结论 | 本轮复审后 | 说明 |
|---|---|---|
| 联合迁移安全、顺序正确 | ✅ 仍成立 | 迁移文件零改动；链 0 断链；`generate` 幂等 |
| 下载核心零回归 | ✅ 仍成立 | 下载核心零 diff；14 项保护矩阵随 190 个用例全绿 |
| D1 具备可验证的恢复方案 | ✅ 仍成立 | 迁移链未变，恢复演练结论不受影响 |
| B2 SOP 完整 | ⚠️ **需一处补充** | 官方读数录入的角色要求由「只读即可」变为「需读写权限」，SOP §1.3 已补注 |
| TLS 国内外均有真实证据 | ✅ 仍成立 | 与本次修复无关 |
| 安全审计存在未解决问题 | ✅ **已解决 S-1 / S-6** | S-2 独立分析，不阻塞 |

---

## 8. 资源与生产环境

| 项 | 消耗 |
|---|---|
| B2 下载带宽 | **0 字节** |
| B2 Class B 事务 | **0 次** |
| B2 对象删除 | **0 个** |
| 生产 D1 读写 | **0 次** |
| 生产迁移 / Worker 部署 | **0 次** |
| Cloudflare 写操作 | **0 次** |
| 真实 B2 API 调用 | **0 次**（全部用本地假 S3 / 替身） |
| 本机磁盘（新增证据） | `.audit/phase4/` 约 0.6 MB（含 Linux/Windows 回归日志、红绿验证日志、S-2 探针输出） |

---

## 9. 模块状态表

状态取值：`implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`

| 模块 | 状态 | 理由 |
|---|---|---|
| S-1 权限修复 | `integration_tested` | 生产代码 1 行改动；真实鉴权实现 + 真实数据库替身；红绿验证证明用例有判别力 |
| S-6 鉴权拒绝路径覆盖 | `integration_tested` | 401/403 分支**真实执行**（红测证明缺陷状态下会失败）；`lib/authz.ts` 未被 mock |
| 读取接口与既有管理功能 | `integration_tested` | 4 条针对性回归用例 + 190 个全量用例 |
| 联合迁移 | `integration_tested` | 文件零改动；链 0 断链；`generate` 幂等 |
| 下载核心 | `integration_tested` | 零 diff；14 项保护随全量用例通过 |
| S-2 fail-open | `not_run`（本轮不修） | 已完成行为实测与独立分析；修复需人工盘点存量账号权限，属独立立项 |
| 生产环境 | `not_run` | 本轮全程未接触生产 |
| 端到端（真实 Worker + 真实 D1 + 真实 B2） | `not_run` | 需另行授权的隔离预生产阶段 |

---

## 10. 进入隔离预生产前的检查清单

| # | 动作 | 验收标准 | 状态 |
|---|---|---|---|
| 1 | S-1 修复 | POST 使用 `manage_nodes_write`；只读管理员 POST 返回 403 | ✅ 已完成 |
| 2 | S-6 补齐 | 401/403 用例存在且被真实执行 | ✅ 已完成（红绿验证） |
| 3 | 全量回归 | Windows + Docker 真 Linux 均全绿 | ✅ 190/190 × 2 |
| 4 | 迁移链复核 | `generate` 幂等 + 链 0 断链 | ✅ 已复核 |
| 5 | 下载核心零 diff | — | ✅ 已复核 |
| 6 | **确认 B2 SOP 的值班角色权限** | 值班账号具备 `manage_nodes_write`，或指定主管理员录入 | ⬜ **待办** |
| 7 | 正式合并时采用重新生成的 `0014_supreme_random.sql` | `generate` 输出 `No schema changes` | ⬜ 待办（合并阶段） |
| 8 | 更新第三阶段文档中的旧 0014 文件名引用 | grep `flashy_slayback` 无残留 | ⬜ 待办（合并阶段） |
| 9 | S-2 独立立项 | 完成存量账号权限盘点后再切语义 | ⬜ 待办（不阻塞） |

> 第 6 项是本次修复带来的**唯一运维侧新要求**，且立即生效（只读账号不能再录入官方读数）。

---

## 11. 证据文件

| 文件 | 内容 |
|---|---|
| `.audit/phase4/s1-red-green-verification.log` | **红绿验证的真实捕获输出**（RED 3 例失败 / GREEN 18 例全过 / 恢复校验） |
| `.audit/phase4/run-red-green.ps1` | 红绿验证脚本（可重跑） |
| `.audit/phase4/recheck-windows-regression.log` | Windows 全量回归真实输出（190/190） |
| `.audit/phase4/recheck-linux-integration.log` | Docker 真 Linux 全链路真实输出（190/190 + 3 个构建 EXIT=0） |
| `.audit/phase4/run-windows-recheck.ps1` / `run-linux-recheck.ps1` | 两条回归链路的捕获脚本 |
| `.audit/phase4/snapshot-chain-verify.txt` | 快照链逐条复核（15 条，0 断链） |
| `.audit/phase4/verify-snapshot-chain.cjs` | 快照链校验脚本（可重跑） |
| `.audit/phase4/s2-behavior-probe.ts` / `.txt` | S-2 行为矩阵实测（调用生产代码纯函数） |
| `.audit/phase4/route.ts.fixed.bak` | 红绿验证过程中的修复版本备份（用于比对） |

---

## 关联文档

- `S2_PERMISSION_FAIL_OPEN_ANALYSIS.md` —— S-2 独立风险分析与三步法修复建议
- `README.md` —— 本目录索引与最终结论
- `SHA256SUMS.txt` —— 完整性校验清单
