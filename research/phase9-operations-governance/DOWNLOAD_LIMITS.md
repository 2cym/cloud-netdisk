# Phase 9 · 任务 D：下载限额设计（每用户每日流量配额）

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**设计性质**：**现状记录 + 设计确认**（已实现并测试，本文档不再新增代码）
**是否已实现**：✅ **已实现** —— `lib/download-quota.ts`，在 `lib/webdav/handler.ts` 中消费
**已测试**：`test/download-quota.test.ts`（20 例）

---

## 一、计量口径

| 维度 | 定义 | 位置 |
|---|---|---|
| **单位** | 字节 | `lib/download-quota.ts` |
| **按日** | UTC 日键 `YYYY-MM-DD`（与 B2 免费档 00:00 GMT 重置口径一致，可直接对账） | `utcDayKey()` |
| **按用户** | `users.id`，每个用户独立一条当日记录 | `download_quota_usage(user_id, day, bytes)` |
| **单次请求计入量** | 无 Range → 文件大小；有合法 Range → 该分段实际长度；Range 非法/越界 → 按整段计（随后 416 并归还预扣额度） | `expectedDownloadBytes()` |
| **断点续传** | 分段起点 > 0 的续传段只计该段长度；各段互不重叠，总和等于文件大小，**不重复计费** | 同上注释 |
| **直传（302 预签名）** | 应用看不到真实传输字节，按文件大小**估算** | `lib/download-quota.ts` 文档 |
| **中转** | 按本次响应实际长度计入 | 同上 |

## 二、限额规则

| 规则 | 行为 | 位置 |
|---|---|---|
| **默认不限** | `users.download_quota_bytes` 为 `null` = 不限；存量账号全部 `null`，行为零变化，不产生额外写入 | `reserveDownloadQuota()` 第 1-2 分支 |
| **单次超过整日配额** | 必然拒绝，**不写库**（避免污染用量记录） | 第 158-162 行 |
| **守候式原子扣减** | `INSERT ... ON CONFLICT DO UPDATE ... WHERE bytes + amount <= quota RETURNING`；守候不满足时 DO UPDATE 被跳过、`RETURNING` 返回空行，**被拒请求不扣费** | 第 165-173 行 |
| **并发安全** | 两个并发请求各自拿到串行后的真实值，**必然只有一个越过配额线** | 无读-改-写窗口，单条原子语句 |
| **主管理员豁免** | 与存储配额同一语义 | `isMainAdmin(email)` |
| **拒绝响应** | HTTP **429** + `DOWNLOAD_QUOTA_ERROR = "download_quota_exceeded"`，客户端据此展示「今天用完了」 | `DOWNLOAD_QUOTA_STATUS` |
| **零字节请求** | 不写一行记录（不值得） | `amount === 0` 提前返回 |

## 三、补偿（失败路径）

`releaseDownloadQuota(db, userId, bytes)`：把当日用量减回去，**不会减成负数**。用于「已预扣、上游随后失败、实际没有传输」的补偿。

## 四、消费点

- `lib/webdav/handler.ts:237`：`reserveDownloadQuota(db, user.id, user.email, chargedBytes)`；失败返回 429；上游失败时 `releaseDownloadQuota` 补偿。
- `app/api/admin/users/route.ts:7`：`utcDayKey` 用于配额 UI。

## 五、与 B2 计费口径的关系

- B2 免费档：1 GB/日 + 2500 次 Class B/日，00:00 GMT 重置，**无公开用量查询 API**。
- 应用侧只能观测「签发了几次下载/多少字节」，看不到「哪个用户吃了多少额度」。
- 因此配额做在**用户维度**，省下的是真实 B2 额度；应用侧口径与 B2 计费口径一致（重复下载同一段在上游也重复计费，应用同样按段累加不重复）。
- 经 Cloudflare 中转的字节不计入 B2 下载带宽计数器，但 Class B 照计 —— 这一点在计量时**不区分来源**，只记录用户维度的实际传输字节。

## 六、已识别的差距（任务 E 候选，不在此轮实现）

| # | 差距 | 说明 |
|---|---|---|
| D-1 | **无「普通管理员例外」规则** | 目前只有「主管理员豁免」。如需普通管理员也豁免，需新增角色或白名单；记录为待决策。 |
| D-2 | **配额以用户维度记录，不区分节点** | 无论从哪个节点下载，都计入同一用户同一天的记录。已天然一致，无需额外处理。 |

## 七、结论

下载限额的**核心机制已经实现并经测试验证**：

- **原子扣减**（无读-改-写窗口、并发只有一个越过线、被拒不扣费）✓
- **补偿机制**（失败路径归还，不成负数）✓
- **UTC 日口径与 B2 重置时刻对齐** ✓
- **默认不限，存量零变化** ✓
- **主管理员豁免** ✓
- **HTTP 429 + 可读错误码** ✓
- **测试**：`download-quota.test.ts` 20 例，均在 296/296 回归中绿。

---

## 八、证据索引

| 证据 | 位置 |
|---|---|
| 下载配额实现 | `lib/download-quota.ts` |
| 下载路径消费 | `lib/webdav/handler.ts:237,240-266` |
| 20 例配额测试 | `test/download-quota.test.ts` |
