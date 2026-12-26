# 每日下载流量配额 · 功能实施报告

- **功能来源**：`docs/pre-deploy-decisions.md` §二「若希望进一步压低 B2 下载配额，可考虑：给下载接口加**每用户每日下载流量配额**（`lib/quota.ts` 已有上传配额的现成模式可参考）」
- **分支**：`docs/phase4-recheck`（在第四阶段复审提交 `1ac888f` 之上）
- **性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
- **生产环境接触**：**0 次**（未合并 main、未推送、未执行生产迁移、未部署、未触碰真实 B2）

---

## 0. 结论

新增**每用户每日下载流量配额**功能，覆盖全部 **5 个下载出口**（所有者直传/中转、文件夹打包、公开分享、开放 API、WebDAV）。

| 关键属性 | 结果 |
|---|---|
| 存量账号行为 | **零变化**：默认不限额，且不产生任何额外数据库写入 |
| 超限响应 | `429` + `Retry-After`（下一个 UTC 日零点）+ 错误码 `download_quota_exceeded` |
| 计量口径 | 与 B2 一致：按本次请求实际涉及字节计入；**断点续传不重复计费** |
| 并发正确性 | 原子语句扣减，**不存在「先查后写」窗口**；并发下恰好放行一个 |
| 被拒请求 | **不扣费** |
| 上游失败（403/412/416） | **归还预扣额度**（一个字节都没传出去） |
| 红绿验证 | 3 轮缺陷态，精确命中 **9 / 2 / 1** 例失败；绿态 **20/20** |
| 全量回归 | Windows **236/236**、Docker 真 Linux **236/236**，全部 EXIT=0 |

---

## 1. 为什么做这个功能

B2 免费档的日配额是**硬约束**：下载带宽与 Class B 事务数在 **00:00 GMT** 触顶后，
所有下载返回 `403 AccessDenied: cap exceeded`（`docs/download-optimization.md` 有实测记录）。

问题在于 **B2 没有公开的用量查询 API**：官方计数器只在控制台页，应用侧只能看到
「Worker 发起/签发了几次下载」，**看不到「哪个用户吃掉了额度」**。于是：

- 额度被谁用光 → 查不出来；
- 想压住额度 → 只能在**用户维度**设限，而不是等到触顶才发现。

本功能就是补上这一层：**给每个用户一个每日可下载字节上限**，超了直接拒绝，
省下的是真实的 B2 额度，而不是事后统计。

---

## 2. 数据模型（迁移 `0015_tiny_zzzax.sql`）

```sql
CREATE TABLE `download_quota_usage` (
  `user_id` text NOT NULL,
  `day` text NOT NULL,          -- UTC 日期 YYYY-MM-DD
  `bytes` integer DEFAULT 0 NOT NULL,
  PRIMARY KEY(`user_id`, `day`),
  FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade
);
CREATE INDEX `idx_download_quota_usage_day` ON `download_quota_usage` (`day`);
ALTER TABLE `users` ADD `download_quota_bytes` integer;
```

### 三个关键选择

1. **`download_quota_bytes` 可空且无默认值** → 存量账号一律为 `NULL` = **不限**，
   不需要任何数据迁移，也不会因为发布而改变任何人的行为。
2. **用量表按 `(user_id, day)` 主键** → 一个用户一天一行，天然去重；
   `day` 是 **UTC 日**，与 B2 配额重置时刻对齐，两个数字可以直接对照。
3. **不记录「不限额」用户的用量** → 默认路径**零写入**，不增加任何 DB 开销。

---

## 3. 计量口径（本功能最容易做错的地方）

### 3.1 口径表

| 场景 | 计入字节 | 说明 |
|---|---|---|
| 直传（302 预签名） | 文件大小 | 应用看不到真实字节，**按大小估算**（保守） |
| 中转（整段） | 文件大小 | 精确 |
| 中转（Range 分段） | 该段长度 | 精确；各段互不重叠 |
| 文件夹打包 | 目录内文件总大小 | ZIP 为 STORE 模式，字节数≈文件总和 |
| WebDAV `HEAD` | **0** | 不取 body，不消耗额度 |
| 上游 403 / 412 / 416 | **0**（归还） | 一个字节都没传出去 |

### 3.2 为什么分段下载不会重复计费

`bytes=0-29` 与 `bytes=30-59` 两段**互不重叠**，各计 30 字节，合计 60 = 文件大小。
这与 B2 的计费口径一致（B2 侧也是按实际传输字节计）。

### 3.3 为什么直传要按文件大小估算

直传签发预签名 URL 后，浏览器直接向 B2 取数，应用**拿不到真实字节数**。
若直传不计量，限额就等于形同虚设（谁都可以走直传绕过）。
因此直传按文件大小**预扣**——宁可略高估（用户中途取消会白扣一点），
也不能漏计（漏计 = 限额失效）。

### 3.4 归还规则

**只有一个字节都没传出去的失败才归还**：上游 403（配额触顶）/ 412（If-Range 失配）/
416（越界）都发生在响应体开始之前 → 归还；
文件夹打包中途失败（客户端断开）时客户端已收到部分数据 → **不归还**。

---

## 4. 并发正确性：为什么不用「先查后写」

最直觉的写法是「先查当日已用 → 判断是否超限 → 再写入用量」，但这存在**读-改-写窗口**：
两个并发请求各自读到「还没超」，各自放行，最终双双超限。

本实现把「判断 + 扣减」压成**一条原子语句**：

```sql
INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, ?)
ON CONFLICT(user_id, day) DO UPDATE SET bytes = bytes + ?
WHERE bytes + ? <= ?          -- 守卫：越过配额线则整条语句不产生变更
RETURNING bytes
```

- `RETURNING` 返回扣减后的当日总量 → 每个请求拿到的是**串行后的真实值**，
  必然只有一个越过配额线；
- 守卫不满足时 DO UPDATE 被跳过、**RETURNING 返回空行**，且**原行的字节数保持不变**
  → 被拒的请求**不扣费**，也不需要「扣了再退」的补偿写；
- 单次请求就超过整日配额时，直接拒绝且不写库。

实测（`.audit/phase4/dq-sql-probe.ts`，真实 SQLite + 生产同一条 SQL）：

```
首次插入路径      reserve(40, 100) -> 40      当前用量 = 40
累加路径          reserve(30, 100) -> 70      当前用量 = 70
超限路径          reserve(40, 100) -> null    当前用量 = 70   ← 拒绝且不扣费
恰好等于配额      reserve(30, 100) -> 100     当前用量 = 100
再加 1 字节       reserve(1, 100)  -> null    当前用量 = 100
并发预扣          两个并发 reserve(80) -> [80, null]，当前用量 = 80  ← 恰好放行一个
```

---

## 5. 接入的 5 个下载出口

| 出口 | 文件 | 计费对象 |
|---|---|---|
| 所有者下载（直传 + 中转） | `app/api/download/[id]/route.ts` | 文件所有者 |
| 文件夹打包下载 | `app/api/download/folder/[id]/route.ts` | 文件所有者 |
| 公开分享下载 | `app/api/s/[token]/download/route.ts` | **分享所有者**（访客可能没有账号） |
| 开放 API 下载 | `app/api/open/download/[id]/route.ts` | **令牌所有者** |
| WebDAV `GET` | `lib/webdav/handler.ts` | 账号本人 |

### 5.1 预扣时机

- **直传**：必须在**签发预签名 URL 之前**预扣——一旦签发，浏览器就直接去 B2 取数，
  应用再也无法收回。
- **中转**：在**取上游之前**预扣——超限时不应该先去 B2 拉数据
  （那会白白消耗 B2 额度，正是这个功能要省的东西）。
  用例 B7 专门断言「被拒绝的整包下载一个 GET 都没打到 B2」。
- **文件夹打包**：整包一次预扣（合计大小），在开始流式打包之前。

### 5.2 护栏

静态用例 C1 断言 **5 个出口的源码里都出现 `reserveDownloadQuota`**——
将来新增下载出口时若漏接，会立刻被测试拦下。

---

## 6. 后台管理

| 能力 | 接口 | 界面 |
|---|---|---|
| 设置/清除每日下载配额 | `POST /api/admin/users/{id}`，action=`set_download_quota` | 人员管理 → 调整配额 → 每日下载流量配额 |
| 查看当日用量 | `GET /api/admin/users` 返回 `downloadQuotaBytes` / `downloadUsedToday` / `downloadUsageDay` | 人员列表「今日下载 X / Y」 |

- 权限沿用 `manage_users_write`；**主管理员受保护**（不能给别人改主管理员的额度，
  也不能改自己的）；
- 动作写入审计日志：`user.download_quota.update`；
- 存储配额与下载配额**分开保存**（两个独立按钮），避免一次操作只落一半。

---

## 7. 红绿验证（真实捕获输出）

证据：`.audit/phase4/dq-red-green-verification.log`
脚本：`.audit/phase4/run-dq-red-green.ps1`（可重跑）

**方法**：分三轮，每轮**只**把一处生产代码改回缺陷态，跑 `test/download-quota.test.ts`，
记录失败用例；随后恢复并复跑。

### 第 1 轮：配额完全不生效（`reserveDownloadQuota` 永远放行）

```
not ok  7 - B1 中转下载：成功下载计入当日用量
not ok  8 - B2 超限拒绝：429 且被拒不扣费（用量保持不变）
not ok  9 - B3 直传（302）同样计费：按文件大小估算，签发前就扣
not ok 10 - B4 分段下载：各段互不重叠，总计入量等于文件大小（不重复计费）
not ok 11 - B5 分享下载：按分享所有者计费（访客没有账号）
not ok 12 - B6 开放 API：按令牌所有者计费
not ok 13 - B7 文件夹打包：超限时 429，且一个字节都没从 B2 取
not ok 14 - B8 WebDAV：GET 超限 429；HEAD 不消耗额度
not ok 16 - B10 并发：两个请求抢同一份额度，只能放行一个
# tests 20 / # pass 11 / # fail 9        RED_EXIT=1
```

### 第 2 轮：分段一律按整段计（断点续传被重复计费）

```
not ok  3 - A3 expectedDownloadBytes：整段 / 分段 / 后缀 / 非法 的字节数口径
not ok 10 - B4 分段下载：各段互不重叠，总计入量等于文件大小（不重复计费）
# tests 20 / # pass 18 / # fail 2        RED_EXIT=1
```

### 第 3 轮：分享出口不预扣

```
not ok 11 - B5 分享下载：按分享所有者计费（访客没有账号）
# tests 20 / # pass 19 / # fail 1        RED_EXIT=1
```

### 绿（恢复后）

```
# tests 20 / # pass 20 / # fail 0        GREEN_EXIT=0
--- 恢复校验 ---
  三个文件均与修复版本逐字一致：True
```

**判别力说明**：三轮的失败集**互不相同且精确**——第 2 轮只挂 A3+B4、第 3 轮只挂 B5，
说明这两个用例确实在测「分段口径」与「按所有者计费」这两件事，
而不是被别的用例顺带覆盖。第 1 轮覆盖「配额是否真的生效」这条主线。

---

## 8. 回归

### Windows（Node v22.24.0）

`.audit/phase4/recheck-windows-regression.log`（**最终状态复跑，15:00:45 起**）：
```
TYPECHECK_EXIT=0
# tests 236 / # pass 236 / # fail 0 / # skipped 0
TEST_EXIT=0
```

### Docker 真 Linux（debian:bookworm + Node v22.20.0）

`.audit/phase4/recheck-linux-integration.log`（**最终状态复跑，15:05 落盘**）：

```
NPM_CI_EXIT=0
TYPECHECK_EXIT=0
# tests 236 / # pass 236 / # fail 0
TEST_EXIT=0
NEXT_BUILD_EXIT=0
OPENNEXT_EXIT=0
DOCKER_LINUX_CHECK_DONE
```

### 用例数量演进

| 阶段 | 用例数 | 增量 |
|---|---|---|
| 第四阶段复审后（`1ac888f`） | 216 | — |
| **每日下载配额功能后** | **236** | **+20（配额语义 + 5 个出口集成 + 护栏）** |

**既有 216 个用例无一失败、无一被跳过。**

---

## 9. 迁移与快照链

- 新增 `0015_tiny_zzzax.sql`（建表 + 建索引 + 加可空列），**只加不改**，不影响存量数据；
- 快照链 **16 条 0 断链**，`0015.prevId === 0014.id`；
- `npx drizzle-kit generate` → `No schema changes, nothing to migrate`；
- **未对生产 D1 执行任何迁移**。

---

## 10. 模块状态

| 模块 | 状态 | 理由 |
|---|---|---|
| 每日下载配额核心库 | `integration_tested` | 生产代码实改；真实 SQLite 上验证原子扣减语义 |
| 5 个下载出口接入 | `integration_tested` | 真实路由 + 假 S3 的集成用例；红绿验证证明判别力 |
| 后台设置配额 / 查看用量 | `integration_tested` | 真实路由集成用例（B12） |
| 迁移与快照链 | `integration_tested` | 链 16 条 0 断链；`generate` 无变更 |
| 生产环境 | `not_run` | 本轮未接触生产 |
| B2 真实额度 | `not_run` | 全程假 S3，真实额度消耗 0 |

---

## 11. 已知边界（如实记录）

1. **直传路径是估算**：浏览器可能中途取消，那部分字节实际没被下载，但已计入用量
   （保守方向：宁可略高估，不可漏计）。
2. **文件夹打包中途失败不归还**：客户端已收到部分数据，B2 侧也已消耗对应字节。
3. **不限额用户不记用量**：默认路径零写入；因此后台「今日下载」对不限额账号恒为 0，
   这是设计而非缺陷（要全局视角请用 Class B 监控看板）。
4. **配额按用户、不按节点**：多节点下用量汇总到用户维度。
5. **只统计下载**：上传配额是既有能力，本功能不涉及。
6. **公开分享是双刃剑**：分享下载记在所有者头上，因此**匿名访客反复拉取分享链接
   会消耗所有者的当日额度**。这正是本功能要解决的问题（保护 B2 额度），
   但也意味着所有者可能被「烧掉额度」而当天无法再下载——处置方式是取消该分享，
   而不是关闭配额功能（关闭后所有人的流量都会无上限地吃掉 B2 额度）。

---

## 12. 证据文件

| 文件 | 内容 |
|---|---|
| `.audit/phase4/dq-red-green-verification.log` | **红绿验证真实捕获输出**（3 轮缺陷态 + 绿态 + 逐字还原校验） |
| `.audit/phase4/run-dq-red-green.ps1` | 红绿验证脚本（可重跑；含「基线必须干净」护栏） |
| `.audit/phase4/dq-sql-probe.ts` | 原子扣减语义的实测探针（真实 SQLite） |
| `.audit/phase4/recheck-windows-regression.log` | Windows 全量回归（236/236） |
| `.audit/phase4/recheck-linux-integration.log` | Docker 真 Linux 全链路（236/236） |
| `.audit/phase4/snapshot-chain-verify.txt` | 快照链复核（16 条 0 断链） |
| `test/download-quota.test.ts` | 新增 20 例 |

### 清单的可复算性

`research/phase5-download-quota/SHA256SUMS.txt` 共 **24 项**，工作区逐项复算
`checked=24 mismatch=0 missing=0`；在**全新检出**（`git worktree add --detach`）上：

| 项 | 结果 |
|---|---|
| 入库文件（2 份报告 + 2 份 `.gitattributes` + 14 个源文件） | **18 / 18 全部一致，mismatch = 0** |
| 受覆盖文件的 CRLF 计数 | **0**（全部纯 LF） |
| `.audit/phase4/` 原始证据（6 个） | 全新检出中不存在 —— **按设计如此**（该目录被 `.gitignore` 排除，内含 `d1-backup.sql` 明文凭据，绝不可入库）；其哈希在工作区已复算通过 |

> **与第四阶段清单的关系**：`research/phase4-recheck/SHA256SUMS.txt` 锚定在提交 `1ac888f`，
> 在该提交上复验 **20/20 全对**；在当前 HEAD 上有 4 项不符，正是本功能合法修改的
> `.gitattributes`、`app/admin/users/page.tsx`、`app/api/admin/users/route.ts`、
> `app/api/admin/users/[id]/route.ts` —— 属预期，不是清单失效。

---

## 13. 关联文档

- `docs/pre-deploy-decisions.md` —— 本功能的来源（§二）
- `research/phase4-recheck/README.md` —— 第四阶段复审结论（`READY_FOR_ISOLATED_PREPRODUCTION`）
- `research/phase5-download-quota/README.md` —— 本目录索引
