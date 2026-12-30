# Phase 10-A / B2 静态分析报告

**审查对象**：`lib/class-b-monitor.ts`、`lib/b2-usage.ts`、`app/api/admin/usage/class-b/route.ts`、`test/class-b-monitor.test.ts`
**审查方式**：源代码静态分析，**不访问真实 B2 资源，不消耗真实 B2 额度，不运行会产生真实请求的 benchmark**
**审查日期**：2026-12-29

---

## 一、核心结论

| 结论 | 说明 |
|------|------|
| **不消耗真实 B2 额度** | 所有监控逻辑仅读写本地 D1/SQLite 表，不向 B2 发起任何 API 请求 |
| **不调用真实 B2 API** | `trackOperation` / `recordOperation` 只写 `b2_usage_hourly` 本地表；`writeOfficialCounter` 只写 `b2_official_counters` 本地表 |
| **数据来源严格分级** | official（控制台人工读数）> app-observed（Worker 实际请求数）> app-estimate（观测+直传估算），三者在代码中明确分离，不得混用 |
| **直传下载属估算** | 直传由浏览器直接向 B2 取数，Worker 只能看到「签发了预签名 URL」，代码中 `directRedirects` 明确标记为估算，不入账单 |
| **鉴权已修复** | POST 要求 `manage_nodes_write`（S-1 修复），HEAD 要求 `manage_nodes_read`（S-3 修复），不再存在越权风险 |

---

## 二、B2 计费口径核实（基于 2026-12-28 官方页面只读抓取）

| 计费项 | 官方现行口径 | 代码中的对应处理 |
|--------|-------------|-----------------|
| Class B 事务（GetObject/HeadObject 等） | **Free**（官网明确列出 `GetObject`、`HeadObject`、`b2_download_file_by_name`、`b2_download_file_by_id`、`b2_get_file_info` 均免费） | `DEFAULT_THRESHOLDS.dailyQuota = 2500` 仅为默认**告警阈值**，非账单执行限额；用户可通过环境变量 `B2_CLASS_B_DAILY_QUOTA` 覆盖 |
| Class D（Outbound Calls/Event Notification） | 每天前 2,500 次免费，之后 $0.004/10,000 次 | 代码中未单独跟踪 Class D，未声明 Class D 配额 |
| 下载带宽（Egress） | 免费额度 = 月均存储的 3 倍，超出 $0.01/GB | 代码中跟踪 `bytesProxied`（中转实际字节）和 `bytesDirectEstimated`（直传估算字节），均为应用侧观测/估算，非 B2 账单精确值 |
| 每日重置时刻 | 00:00 GMT（UTC） | `utcDay()` / `utcHour()` 使用 `toISOString()`（UTC），与 B2 对齐 |

**重要**：代码注释中 `"B2 免费档实测：2500 次/日"`（`lib/class-b-monitor.ts:63`）基于较早的计费模型，现行官方页面显示 Class B 已免费。该 2500 仅作为默认告警阈值，**不与 B2 账单强制绑定**，不构成缺陷。建议在文档中注明该阈值可通过环境变量覆盖，并与 B2 官方最新计费页面保持同步。

---

## 三、三级数据来源代码级核实

### 3.1 官方账户计量（official）

| 代码位置 | 行为 |
|----------|------|
| `lib/b2-usage.ts:209` `readOfficialCounter` | 从 `b2_official_counters` 表读取人工录入的控制台读数 |
| `lib/b2-usage.ts:227` `writeOfficialCounter` | `INSERT ... ON CONFLICT(day) DO UPDATE`，按 day 主键覆盖，仅管理 API `POST ?action=record_official` 可调用 |
| `lib/class-b-monitor.ts:363-365` `evaluateClassB` | `hasOfficial` 时优先用 `official.classB` 作为 `used`，`source = "official"` |

**结论**：官方读数唯一来源是人工通过管理 API 录入（需从 B2 控制台读取后填入），无自动抓取 B2 账单的代码路径。

### 3.2 应用自身请求计数（app-observed）

| 代码位置 | 行为 |
|----------|------|
| `lib/b2-usage.ts:88` `recordOperation` | 写入 `b2_usage_hourly` 表，按 `(day, hour)` 主键累加 |
| `lib/b2-usage.ts:140` `trackOperation` | 内存缓冲，达到 25 条自动冲刷，抛错不影响主流程 |
| `lib/class-b-monitor.ts:156-161` `observedClassB` | `proxiedDownloads + uploads + deletes`，**不包含** `directRedirects`（直传） |

**结论**：观测值仅统计 Worker 实际向 B2 发起的中转下载、上传、删除请求，不包含浏览器直传。

### 3.3 估算值（app-estimated）

| 代码位置 | 行为 |
|----------|------|
| `lib/class-b-monitor.ts:165-171` `estimatedClassB` | `observedClassB + directRedirects`，直传按签发的预签名 URL 数估算 |
| `lib/class-b-monitor.ts:175-200` `summarizeUsage` | 汇总逐小时行，`estimatedClassB` 包含直传估算 |

**结论**：估算值明确包含直传估算，`DailyUsage` 类型中 `observedClassB` 与 `estimatedClassB` 字段分离，`sourceNote` 在快照中原文声明区分。

---

## 四、鉴权与权限审查

| 接口 | 方法 | 所需权限 | 修复记录 |
|------|------|----------|----------|
| `/api/admin/usage/class-b` | GET | `manage_nodes_read` | S-1：GET 已始终用读权限 |
| `/api/admin/usage/class-b` | POST | `manage_nodes_write` | S-1：从 `manage_nodes_read` 升级为写权限，防止只读管理员污染官方计量表 |
| `/api/admin/usage/class-b` | HEAD | `manage_nodes_read` | S-3：此前 HEAD 完全无鉴权，任何人可知埋点开关状态（1 bit 泄露），现已对齐 |

**结论**：所有管理接口鉴权正确，无越权路径。

---

## 五、不消耗真实 B2 额度的验证依据

| 检查项 | 结果 | 证据 |
|--------|------|------|
| 无 `fetch` 向 B2 端点 | ✅ | 全文搜索 `lib/class-b-monitor.ts`、`lib/b2-usage.ts`、`app/api/admin/usage/class-b/route.ts`，无向 `backblazeb2.com` 或 S3 兼容端点的 HTTP 请求 |
| 无 SigV4 签名 B2 请求 | ✅ | SigV4 签名仅在下载路由（`app/api/download/[id]/route.ts`）用于生成预签名 URL，监控模块不涉及 |
| 测试使用 FakeS3 | ✅ | `test/class-b-monitor.test.ts` 使用 `startFakeS3`，所有 S3 交互走本地假 S3，无真实网络 |
| 官方计量仅人工录入 | ✅ | `writeOfficialCounter` 仅通过管理 API 被调用，需运维从 B2 控制台读取后手动填入 |

**结论**：B2 监控模块**零消耗真实 B2 额度**，可在隔离环境中安全测试。

---

## 六、已知限制与建议

| 项 | 说明 | 建议 |
|----|------|------|
| Class B 默认阈值 2500 基于旧计费模型 | 现行官方页面显示 Class B 免费，2500 仅为默认告警阈值 | 在部署文档中注明阈值可通过 `B2_CLASS_B_DAILY_QUOTA` 等环境变量覆盖，并建议与 B2 官方页面核对 |
| 无自动抓取 B2 账单 | B2 无公开用量查询 API，官方计量只能人工录入 | 文档中明确标注「官方账户计量（人工录入，唯一与账单对齐）」 |
| 直传下载不入观测 | 浏览器直接向 B2 取数，Worker 无法观测真实字节 | `bytesDirectEstimated` 明确标记为估算，前端展示时不得声明为账单精确值 |
| 缓冲丢失风险 | `trackOperation` 内存缓冲在 isolate 回收时未落盘的增量会丢失 | 已通过 `readSnapshot` 前强制 `flushUsage` 缓解，运维查询前可见最新值 |

---

## 六点五、运行时复核（2026-12-30 补充）

本报告第一至五节是**只读静态审查**。静态审查回答不了「坏数据会不会把判级带偏」
这类问题，因此本轮补了一组**运行时护栏**（纯函数调用 + 内存数据，
零真实 B2 请求、零额度消耗、不写生产库）：
`test/phase10-a-billing-guard.test.ts`（P-1 ~ P-8）。

| 编号 | 复核结论 |
|------|---------|
| P-1 | 官方读数为 `0` → 降级到应用估算，`source = "app-estimate"` |
| P-2 | 官方读数为**负数**（数据损坏）→ 降级，坏数据**不参与判级**，`used` 仍为有限非负数 |
| P-3 | 官方读数为 **NaN**（数据损坏）→ 降级，`used` / `ratio` 均有限，`level` 为合法档位 |
| P-4 | 官方读数有效 → `source = "official"`，`used` 取官方值，`drift` 给出官方与估算的偏差（`delta = official - estimated`） |
| P-5 | `observedClassB` 与 `estimatedClassB` 在返回值中**分离且可区分** |
| P-6 | 直传**绝不入观测** —— 且这不只是运行时行为：`observedClassB` 的入参类型里**根本没有** `directRedirects` 字段，想把直传算进观测连编译都过不了 |
| P-7 | 阈值**确实**可被 `B2_CLASS_B_DAILY_QUOTA` 等环境变量覆盖；非法值（如 `warnRatio=5`）回落到默认值，不会把非法值带进判级 |
| P-8 | 运行时代码注释中不得残留未被限定的「2,500 次/日」旧计费说法 |

### 6.5.1 本轮据此落实的代码修改（零逻辑变更，仅注释）

| 文件 | 修改 |
|------|------|
| `lib/class-b-monitor.ts` | `dailyQuota` 的注释改为「只是默认告警阈值，不是 B2 的账单限额」，并写明 2500 的真实性质与可被环境变量覆盖 |
| `lib/download-response.ts` | 把「多打一次 HEAD 只会多烧一次 B2 Class B 事务（免费档每天只有 2,500 次）」改为按现行口径的表述 |

> 本报告第二节表格里「代码中的对应处理」一栏提到的 `lib/class-b-monitor.ts:63`
> 那句旧注释**已于本轮修正**，此处保留原记录以体现审查与整改的对应关系。

研究目录下的历史报告（如 `PHASE9_1_ACCEPTANCE.md`、`PHASE10_A_BILLING_RECHECK.md`）
**保持原样不修改** —— 它们是历史证据，不是活跃说明；P-8 护栏也只检查运行时代码文件。

---

## 七、免责声明

本报告基于源代码静态分析，**未访问真实 B2 资源，未消耗真实 B2 额度，未运行会产生真实请求的 benchmark**。所有关于 B2 计费口径的陈述基于 2026-12-28 对 Backblaze 官方定价页的只读抓取，B2 计费政策如有变更以官方页面为准。
