# Phase 9 · 任务 C：B2 值班账号最小权限设计

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**设计性质**：**只读审计 + 设计方案**（不改任何真实账号、不消耗 B2 额度）
**是否已实施**：❌ **未实施** —— 涉及真实账号权限，必须等待显式授权。

---

## 一、背景：值班账号到底要做什么

从代码看，「值班」这项工作在应用里对应的是 **B2 用量监控与官方计量录入**，入口是 `app/api/admin/usage/class-b/route.ts`。这个接口有三个方法：

| 方法 | 权限门 | 做什么 |
|---|---|---|
| `GET` | `manage_nodes_read` | 读用量快照、四级状态、预计耗尽时间、告警记录 |
| `HEAD` | `manage_nodes_read` | 返回「应用侧埋点是否开启」的 1 bit（`x-b2-usage-tracking`） |
| `POST` | **`manage_nodes_write`** | `action=record_official`：把 B2 控制台读数录入官方计量表；`action=evaluate`：跑评估并落告警 |

`record_official` 会写三张表：`b2_official_counters`（按 day 主键**覆盖式**）、`b2_alert_state`、`b2_alert_events`。

**这是值班工作的核心动作**：每天/每班次从 B2 控制台读到「每日下载带宽」与「Class B 事务数」，录入应用，让告警判级与账单对齐。

---

## 二、关键事实：`manage_nodes_write` 的实际能力边界

我逐个核对了 `manage_nodes_write` 的全部使用点（`PERMISSION_AUDIT.md` §5 已记录来源）：

| # | 能力 | 位置 | 影响 |
|---|---|---|---|
| 1 | **新建存储节点**（写 key/secret、可设默认） | `app/api/admin/nodes/route.ts:72` POST | 新增节点写库；`isDefault=true` 时**清掉旧默认并置位新默认** |
| 2 | **写 B2 官方计量表** | `app/api/admin/usage/class-b/route.ts:40` POST | 覆盖式写 `b2_official_counters`；落告警 |
| 3 | 读节点列表 / 用量 | 不需要写权限（`_read` 即可） | — |

**关键发现**：`app/api/admin/nodes/route.ts` **只有 `GET` 与 `POST`，没有 PATCH/PUT/DELETE**。也就是说：

> **`manage_nodes_write` 不包含「改已有节点」或「删节点」的能力。**

这意味着**它无法直接破坏已有节点**。但它可以通过两种方式**间接影响其它节点**：

### 2.1 间接影响之一：切换默认节点会改变**所有后续新文件**的落点

`POST` 带 `isDefault: true` 时会执行（`app/api/admin/nodes/route.ts:122`）：

```ts
db.update(storageNodes).set({ isDefault: false }),        // 清掉当前默认
db.insert(storageNodes).values({ ..., isDefault: true }), // 置位新默认
```

放在**同一个 `db.batch()`**（事务性）。这个动作**不影响已有文件**（它们的 `nodeId` 已经固定），但会改变**之后所有新上传文件的落点** —— 如果新默认节点是不可用的（比如配置写错），新上传会失败或落到错误的桶。

**缓解**：`lib/storage-node-policy.ts:268` 的 `assertCanSetDefault(node)` 会拒绝把「停用或配置不完整」的节点设为默认（错误码 `default_node_invalid`）。因此**不能把一个明显不可用的节点直接设成默认**。

### 2.2 间接影响之二：录入错误的官方计量会让告警判级失真

`b2_official_counters` 是**按 day 主键覆盖式**写入（`writeOfficialCounter`）。录入一个错误的数字会：

- 让「今天还剩多少额度」的推算错误 → 告警该响不响 / 不该响乱响；
- 但**不会**让真实 B2 额度被消耗。**它是观测数据，不是执行设备。**

**这是 `manage_nodes_write` 最实际的危害**：值班账号可以污染唯一与账单对齐的数据源（S-1 修复的正是「只读管理员能写这张表」）。

---

## 三、最小权限结论

### 3.1 结论表

| 值班操作 | 只需要 | 是否需要 `manage_nodes_write` |
|---|---|---|
| 查看用量快照 / 状态 / 耗尽时间 | `manage_nodes_read` | ❌ |
| 查看告警记录 | `manage_nodes_read` | ❌ |
| 判断埋点是否开启（HEAD） | `manage_nodes_read` | ❌ |
| **录入 B2 控制台读数**（`record_official`） | — | ✅ **需要写权限** |
| **跑一次评估并落告警**（`evaluate`） | — | ✅ 需要（会写 `b2_alert_state`/`b2_alert_events`） |
| 新建存储节点 / 设默认节点 | — | ✅ 需要（但值班账号**不该**有这个能力） |

### 3.2 问题所在：一个权限承担了两件不相关的事

`manage_nodes_write` 同时门控：

- **存储节点生命周期**（新建节点、切默认节点）—— 这是**基础设施变更**，属主管理员职责；
- **B2 用量计量录入**（写观测表）—— 这是**日常值班操作**。

**把这两件事捆在一个权限里，导致「要给值班账号录入计量的能力」就等于「要给值班账号变更存储节点的能力」** —— 这正是过度授权的来源。

### 3.3 建议：拆出独立的 `manage_b2_usage` 权限

| 方案 | 做法 | 评价 |
|---|---|---|
| **S1. 新增 `manage_b2_usage` 权限（推荐）** | 新增一个权限枚举，专门门控 `class-b` POST；`manage_nodes_write` 不再门控它 | ✅ 最小权限真正实现；值班账号给 `manage_nodes_read` + `manage_b2_usage`，**拿不到新建节点/切默认的能力** |
| S2. 复用现有权限，靠流程约束 | 值班账号给 `manage_nodes_read`，录入由主管理员做 | ⚠ 值班失去录入能力，退化为「只读值守」，需人工转交读数 |
| S3. 保持现状 | 值班账号给 `manage_nodes_write` | ❌ 值班即可新建节点、切默认节点、污染计量表 |

**S1 的代价**：新增一个权限枚举 → 需要：
1. `lib/permissions.ts` 的 `PERMISSIONS` 数组加一项；
2. `PERMISSION_LABELS` 加中文名；
3. `class-b` POST 的门从 `manage_nodes_write` 改为 `manage_b2_usage`；
4. **存量兼容**：已有的 `manage_nodes_write` 账号**不再自动获得** `manage_b2_usage` —— 需要主管理员显式分配（这正是「显式授予」原则）；
5. **无数据库迁移**（权限就是 JSON 数组，加一项枚举值不需要改 schema）。

**S1 的一个风险**：如果某账号原本靠 `manage_nodes_write` 录入计量，切换后**它突然失去录入能力**。缓解：切换前盘点「哪些账号在用 `manage_nodes_write`」，提前分配新权限；或临时让 `class-b` POST **同时接受** `manage_nodes_write` 或 `manage_b2_usage`（过渡期双门），观察一个周期后再收紧。

> 双门过渡是这里唯一需要的额外复杂度，且它是**临时的**、有明确退出条件的。

---

## 四、其余待明确项

### 4.1 写权限是否可能影响其它节点？

**直接：否。** `manage_nodes_write` 无「改/删已有节点」接口（§2）。

**间接：是，两条路径**（§2.1、§2.2）：
- 切默认节点改变**未来**新文件的落点（受 `assertCanSetDefault` 约束，不能指向明显不可用的节点）；
- 污染官方计量表，使**告警判级**失真（不影响真实额度）。

**它不会做的**：
- 不会让已有文件跨节点迁移（`nodeId`/`r2Key` 是固定列，`lib/storage-node-policy.ts` 的核心不变式第 1 条明示「解析不到就抛错，绝不静默回退到别的节点」）；
- 不会让读取跨节点（同上）。因此**多节点隔离不受 `manage_nodes_write` 影响**。

### 4.2 如何记录操作者、操作对象、操作结果

| 动作 | 当前记录 | 缺口 |
|---|---|---|
| 新建节点 | **无审计日志** ⚠ | `app/api/admin/nodes/route.ts` 没有调用 `writeAuditLog` |
| 设默认节点 | 同上（含在 POST 里） | 同上 |
| 录入官方计量 | **部分**：`recordedBy` 记入 `b2_official_counters`（`authz.ctx.email`） | 不在 `audit_logs` |

**建议**（属任务 E 候选）：
1. `admin/nodes` POST 补 `writeAuditLog`（新增动作 `node.create`，details 含 `name`/`endpoint`/`bucketName`/`isDefault`，**绝不含 secretKey**）；
2. `class-b` `record_official` 补 `audit_logs` 一条（动作如 `b2.usage.record`，details 含 `day`/`classB`/`bytesDownloaded`/`source`）—— `b2_official_counters.recordedBy` 已有，但审计日志才是统一的「谁做了什么」视图。

> 注意：**审计日志绝不能记 secretKey / accessKey**。`admin/nodes` 的 GET 已经做了脱敏（`accessKeyMasked`、`hasSecret`），写审计时同样必须遵守。

### 4.3 权限撤销后，已有会话与 API 请求如何处理

**这是本项目已解决得比较好的一点**，值得明确写下来：

| 层 | 数据来源 | 撤销后生效时机 |
|---|---|---|
| **服务端 API**（`requirePermission`） | **每次查数据库**（`lib/authz.ts:79`） | **立即生效** ✅ |
| **中间件** | 只查「是否登录」，不做角色/权限判定 | 不涉及 |
| **客户端界面**（`admin/layout.tsx`、按钮显隐） | **JWT 快照** | 需**重新登录**才刷新 ⚠ |

即：**权限撤销后，API 立刻拒绝；但界面可能还显示着按钮**（点下去会 403）。这个「界面滞后」是 JWT 快照的固有代价，方向是**安全**的（不会出现「界面没有、后端放行」的反向事故）。

**因此值班账号权限撤销的运维提示**：撤销后通知当事人**重新登录**，避免看到按钮却点不动而产生困惑。

**一个例外需要知道**：主管理员（邮箱白名单）**不受权限数组影响** —— 撤销它的权限不产生任何效果（`hasPermission` 第一步就短路）。因此主管理员不是「撤销」的对象。

### 4.4 是否可以拆分更细的粒度

现有枚举里，与节点/存储相关的只有 read 与 write 两档。按 §3.3 的 S1 方案，拆出 `manage_b2_usage` 后：

| 角色 | 建议权限 |
|---|---|
| 值班（记录计量 + 看用量） | `manage_nodes_read` + `manage_b2_usage` |
| 节点维护（新建/切默认） | `manage_nodes_write` |
| 主管理员 | 全部（硬编码） |

**不建议继续细分**（例如把「新建节点」与「设默认节点」再拆开）：当前 `POST` 是一个原子动作（新建时可选设默认），拆权限会造成「能建不能设默认」这种半截状态，反而更难解释。**先做 S1 这一步，观察真实需求再决定是否继续细分。**

---

## 五、待决策项

| # | 决策 | 影响 |
|---|---|---|
| C-1 | **是否采用 S1（新增 `manage_b2_usage`）** | 决定了值班账号能否最小权限化 |
| C-2 | 是否采用**双门过渡**（一段时间内同时接受 `manage_nodes_write`） | 影响是否会有账号突然失去录入能力 |
| C-3 | 是否给 `admin/nodes` POST 补审计日志 | 影响「谁改了节点」的可追溯性 |
| C-4 | 值班账号的**具体账号**是哪一个 | 未定则无法实施与验证 |
| C-5 | 值班账号是否需要查看**节点列表**（含 endpoint/bucket 名称） | 若不需要，连 `manage_nodes_read` 都可再收窄为仅用量只读 |

**在这些决策作出之前，不修改任何真实账号。**

---

## 六、结论

1. **值班账号确实需要写权限** —— 录入 B2 控制台读数是写库动作（`b2_official_counters` 覆盖式写入）。
2. **但它不需要 `manage_nodes_write`** —— 那个权限还包含「新建存储节点 / 切换默认节点」，属基础设施变更，与值班职责无关。
3. **问题本质是权限粒度太粗**：一个 `manage_nodes_write` 绑定了「基础设施变更」与「观测数据录入」两件不相关的事。
4. **建议拆出 `manage_b2_usage`**，让值班账号拿到「读用量 + 录计量」而拿不到「改节点」。
5. **多节点隔离不受此权限影响**（无改/删节点接口，且 `nodeId`/`r2Key` 固定、解析不到即抛错绝不回退）。
6. **撤销立即生效于 API，界面滞后到下次登录** —— 这是有利安全的特性，运维上需告知当事人重新登录。

---

## 七、证据索引

| 证据 | 位置 |
|---|---|
| `manage_nodes_write` 全部使用点 | `PERMISSION_AUDIT.md` §5 |
| 节点 POST（无 PATCH/DELETE） | `app/api/admin/nodes/route.ts` |
| 设默认节点的 batch 事务与守卫 | `app/api/admin/nodes/route.ts:118-138`、`lib/storage-node-policy.ts:268` |
| class-b 三方法权限门 | `app/api/admin/usage/class-b/route.ts:31,39,117` |
| 官方计量表写入 | `lib/b2-usage.ts`（`writeOfficialCounter`） |
| 服务端每次查库 | `lib/authz.ts:26-39,68-87` |
| JWT 快照与界面判定 | `lib/auth.ts`、`app/admin/layout.tsx` |
| 多节点核心不变式 | `lib/storage-node-policy.ts`（模块头注释第 1-3 条） |
| 审计动作清单 | `lib/audit.ts:11-48` |
