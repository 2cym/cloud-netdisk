# 全量测试报告（Phase 5 收尾）

- 仓库：`2cym/cloud-netdisk`
- 分支：`feature/phase9-1-quota-bypass-fix`
- 提交：`e7fdecfbc5509726db02aeb70d4d61dc8cc4b6db`
- 执行时间：2026-12-29 20:26 ~ 21:38 (GMT+0800)
- 双平台执行：Windows（Node v22.24.0）+ Linux/WSL2（Node v22.24.0）

## 一、测试命令

```bash
node --experimental-test-module-mocks --import ./test/register.mjs --test test/*.test.ts
```

## 二、执行结果总览

| 平台 | 退出码 | 测试总数 | 通过 | 失败 | 跳过 | todo | 耗时 |
|------|--------|---------|------|------|------|------|------|
| Windows | **0** | 365 | 365 | 0 | 0 | 0 | 59.2 s |
| Linux (WSL2) | **0** | 365 | 365 | 0 | 0 | 0 | 31.7 s |

两个平台的 TAP 结尾统计一致：

```
1..365
# tests 365
# suites 0
# pass 365
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

`not ok` 出现次数：**0**（Windows 与 Linux 均为 0）。

日志留存：`test-report-windows.log`（Windows）、`linux-test.log`（Linux）。

## 三、阶段 5 两个 API 的用例明细

以下 15 个用例在 **Windows 与 Linux 双平台均单独复跑并全部通过**。

### 3.1 `/api/admin/nodes/[id]/health` —— H-1 ~ H-10

| 编号 | 用例 | 断言要点 | Windows | Linux |
|------|------|---------|---------|-------|
| H-1 | 未登录返回 401 | `status === 401` | ok | ok |
| H-2 | 普通用户无 `manage_nodes_read` 返回 403 | `status === 403` | ok | ok |
| H-3 | 节点不存在返回 404 | `status === 404` 且 `error === "not_found"` | ok | ok |
| H-4 | 配置不完整：`healthy=false`，**不发起任何探测** | `checks.config.ok === false` 且探测次数 **= 0** | ok | ok |
| H-5 | 端点 200 → `healthy=true` | `checks.reachable.ok === true`；探测 URL 精确等于该节点 endpoint；**方法为 HEAD** | ok | ok |
| H-6 | 端点 500 → `healthy=false` | `checks.reachable.ok === false`，`detail === "HTTP 500"` | ok | ok |
| H-7 | 端点 404 → `healthy=true` | 端点有响应即视为可达；`detail === "HTTP 404"` | ok | ok |
| H-8 | 网络错误 → `healthy=false`，**不抛 500** | `status === 200`；detail 保留 `ECONNREFUSED` 原始错误 | ok | ok |
| H-9 | 多节点隔离 | 查 A 只打 A，查 B 只打 B；**恰好 2 次探测**，不跨节点 | ok | ok |
| H-10 | 响应字段完整性 | `id` / `name` / `healthy` / `checks.config.ok` / `checks.reachable.ok` / `checks.reachable.detail` 全部存在且类型正确 | ok | ok |

**关于此前报告中「只明确列出 H-1 ~ H-9」的问题：已核实为报告遗漏，H-10 实际存在且真实执行通过**
（Windows 输出 `ok 10`，Linux 输出 `ok 10`），并非未执行或被跳过。

### 3.2 `/api/me/download-quota` —— 4 个用例

| 用例 | 断言要点 | Windows | Linux |
|------|---------|---------|-------|
| 未登录返回 401 | `status === 401` | ok | ok |
| 普通用户：有配额 | `quotaBytes=100`、`usedToday=30`、`remainingBytes=70`、`isExempt=false`、`resetInSeconds` 为正数 | ok | ok |
| **配额刚好用完** | `usedToday=100` → **`remainingBytes === 0`（不是 null）** | ok | ok |
| **无配额（null）** | `quotaBytes === null`、`remainingBytes === null`、`isExempt === false` | ok | ok |
| **主管理员豁免** | `isExempt === true`、`remainingBytes === null` | ok | ok |

`remainingBytes` 的边界行为完整覆盖三种取值：

| 场景 | quotaBytes | usedToday | remainingBytes | isExempt |
|------|-----------|-----------|----------------|----------|
| 未设限 | `null` | — | `null` | `false` |
| 有余量 | `100` | `30` | `70` | `false` |
| **刚好用完** | `100` | `100` | **`0`** | `false` |
| 主管理员 | `null` | — | `null` | **`true`** |

## 四、既有测试无回归

全量 365 个用例中，除本轮新增的 15 个外，既有 350 个用例全部保持通过。
重点确认本轮两个新路由**没有破坏**既有的多节点隔离与配额链路：

| 既有测试文件 | 用例数 | 结论 |
|-------------|--------|------|
| `test/default-node.test.ts` | 53 | 全通过（默认节点唯一性、停用/删除保护、并发切换、上传下载同节点） |
| `test/multi-node.test.ts` | 27 | 全通过（**文件只存在于所属节点、读取不跨节点、nodeId 失效不静默回退兜底桶**） |
| `test/file-move.test.ts` | 26 | 全通过（移动后仍在原节点、跨节点 ETag 不得续传） |
| `test/file-batch.test.ts` | 19 | 全通过（批量移动/删除不触碰 B2、节点不变） |
| `test/download-quota.test.ts` | 20 | 全通过（5 个下载出口全部接入配额、被拒不扣费、并发只放行一个） |
| `test/phase10-share-create-limit.test.ts` | 13 | 全通过（分享创建上限、删除不归还名额、并发恰好一个成功） |
| `test/download.test.ts` | 45 | 全通过（Range/If-Range/ETag/条件请求全链路） |
| `test/phase4-*.test.ts` | 18 | 全通过（权限鉴权回归） |

## 五、测试有效性说明（不是「跑过就算」）

- **不接触真实 B2**：全部测试使用 `node:sqlite` + `test/helpers/d1.ts` 的 D1 替身与假 S3，不产生任何真实网络请求，**零真实额度消耗**。
- **不接触生产数据库**：所有迁移在内存 SQLite 上应用。
- **多节点隔离以请求计数验证**：H-9 与既有多节点用例均通过「假 S3 请求计数比对」断言，
  确认读取只打到文件所属节点，不跨节点、不静默回退兜底桶。
- **网络错误真实注入**：`globalThis.fetch` 被替换为抛出 `ECONNREFUSED` 的实现，验证错误路径真实被执行
  （H-8 断言 detail 含 `ECONNREFUSED`，不是空串）。

## 六、类型检查

| 项目 | 命令 | 退出码 | Windows | Linux |
|------|------|--------|---------|-------|
| 主项目 | `tsc --noEmit -p tsconfig.json` | **0** | 0 错误 | 0 错误 |
| 测试项目 | `tsc --noEmit -p test/tsconfig.json` | **0** | 0 错误 | 0 错误 |

Linux 侧日志 `linux-tsc-main.log` / `linux-tsc-test.log` 为 0 字节，即无任何诊断输出。
