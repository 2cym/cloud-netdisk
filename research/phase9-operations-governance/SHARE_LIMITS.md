# Phase 9 · 任务 D：分享上限设计

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**设计性质**：**现状记录 + 设计确认**（已实现并测试，本文档不再新增代码）
**是否已实现**：✅ **已实现** —— `lib/share-limits.ts`，在 `app/api/shares/route.ts` 中消费
**已测试**：`test/share-limits.test.ts`（15 例）

---

## 一、数据库字段

| 列 | 含义 | 默认 | 位置 |
|---|---|---|---|
| `shares.expires_at` | 有效期（timestamp 秒） | `null` = 永久 | `drizzle/schema.ts:108` |
| `shares.download_count` | 已下载次数 | `0` | `drizzle/schema.ts:110` |
| `shares.max_downloads` | 允许最大下载次数 | `null` = 不限（存量零变化） | `drizzle/schema.ts:112` |

## 二、上限与有效期策略

| 项 | 值 | 说明 |
|---|---|---|
| **有效期上限** | `MAX_SHARE_EXPIRY_HOURS = 720`（30 天） | 防止链接事实上永久有效 |
| **单个分享最大下载次数** | `MAX_SHARE_DOWNLOADS = 10000` | 保守上限，避免单链接刷爆额度 |
| **存量分享** | `expires_at = null`，`max_downloads = null` | 永久且无次数上限，行为零变化 |
| **分享下载计数** | 只有「一次新下载的开始」计数（起点为 0 的首个分段算一次；续传段与后缀区间不计数） | `isFirstRangeSpec` 口径，与下载配额一致 |

## 三、状态机

```
shareStatus(share, now)：
  过期 (expires_at < now) → "expired"
  否则且 download_count >= max_downloads → "limit_reached"
  否则 → "active"
```

优先级：过期 > 次数上限。`remainingDownloads() = max(0, maxDownloads - downloadCount)`，null = 不限。

## 四、并发安全

`reserveShareDownload(db, shareId)`：
```sql
UPDATE shares SET download_count = download_count + 1
WHERE id = ? AND (max_downloads IS NULL OR download_count < max_downloads)
RETURNING download_count
```
守候不满足时行不更新、`RETURNING` 返回空 → 判定 `limit_reached`。两个并发请求必然只有一个越过上限。

`releaseShareDownload(db, shareId)`：`MAX(0, download_count - 1)`，补偿失败路径。

## 五、创建接口（`POST /api/shares`）

| 参数 | 语义 | 校验 |
|---|---|---|
| `expiresInHours` | 省略/0 = 永久；1..720 = 相对当前时间 | `resolveExpiry()`，超范围返回 400 `invalid_expiry` |
| `maxDownloads` | 省略/null/0 = 不限；1..10000 = 上限 | `resolveMaxDownloads()`，超范围返回 400 `invalid_max_downloads` |
| `customToken` | 自定义短链，**仅主管理员** | `isMainAdmin(email)`，否则 403 `custom_token_forbidden` |
| 已有分享复用 | 同一文件只保留一条分享；复用时新指定的限制立即落库 | `app/api/shares/route.ts:136-168` |

## 六、与下载配额的耦合

公开分享的下载**记在分享所有者头上**（`lib/share-limits.ts` 头注释）。即分享被下载的流量消耗所有者的每日下载配额。这是现有行为，保持不变。

## 七、已识别的差距（任务 E 候选，不在此轮实现）

| # | 差距 | 说明 |
|---|---|---|
| D-3 | **无「单个用户最多创建多少分享」的上限** | 当前只有单个分享的 `max_downloads`，没有用户级分享总数配额。如需做，应为 `users` 新增 `share_count_limit` 或复用 `quotaBytes` 语义。 |
| D-4 | **已删除文件的分享仍计数** | 分享的 `download_count` 只在下载时递增，与文件是否被软删除无关；文件已删除但分享未失效时，下载会 404（文件层拦截）而不再计数。属设计选择，记录于此。 |

## 八、结论

分享上限的**核心机制已经实现并经测试验证**：

- **原子扣减**（无读-改-写窗口、并发只有一个越过线、被拒不扣费）✓
- **补偿机制**（失败路径归还，不成负数）✓
- **有效期上限 30 天，下载次数上限 10000** ✓
- **存量分享永久且无次数上限，行为零变化** ✓
- **测试**：`share-limits.test.ts` 15 例，均在 296/296 回归中绿。

---

## 九、证据索引

| 证据 | 位置 |
|---|---|
| 分享限制实现 | `lib/share-limits.ts` |
| 分享创建与复用 | `app/api/shares/route.ts` |
| 15 例分享限制测试 | `test/share-limits.test.ts` |
