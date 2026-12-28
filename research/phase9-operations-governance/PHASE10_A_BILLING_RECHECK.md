# Phase 10 · 方向 A 前提复核：Class B 事务计费口径（官方现行定价页）

**分支**：`feature/phase9-1-quota-bypass-fix`（隔离分支）
**性质**：只读取证（read-only）。未联系 B2 账户、未调用真实 B2 API、未消耗任何额度、未改任何生产配置。
**取证时间**：2026-12-28（本地时间）
**取证方式**：`curl` 直接抓取 Backblaze 官方页面，正则去标签后提取正文（非搜索摘要、非第三方转述）。

---

## 一、抓到的官方原文（逐字摘录）

来源 1：`https://www.backblaze.com/cloud-storage/transaction-pricing`

> **Transactions Class B　Cost: Free**
> B2 Native API：`b2_download_file_by_id` `b2_download_file_by_name` `b2_get_file_info`
> S3 Compatible API：`GetObject` `GetObjectLegalHold` `GetObjectLockConfiguration` `GetObjectRetention` **`HeadObject`**
>
> Note: Backblaze supports unlimited data egress, including free egress up to 3x your monthly average storage, with any additional egress priced at $0.01 /GB.

> **Transactions Class D　Cost: The first 2,500 of these calls are free each day, then $0.004 per 10,000**
> Outbound Calls　Event Notification

来源 2：`https://www.backblaze.com/cloud-storage/pricing`（页面 Info 气泡）

> Class A, B, and C API calls are free for pay-as-you-go customers. Class D transactions cost $0.004 per 10,000 calls plus the first 2,500 calls per day are free.

来源 3（同一交易定价页，Class A / C 的列表，供对照）：
- **Class A**（Free）：`b2_delete_*` / `b2_upload_file` / `b2_upload_part` / `PutObject` / `DeleteObject` 等；
- **Class C**（Free）：`b2_authorize_account` / `b2_copy_file` / **`b2_list_file_names`** / `ListObjectsV2` / `ListBuckets` 等。

---

## 二、与仓库既有前提的冲突（本次复核的直接结果）

仓库从 Phase 3/4 起一直沿用的写法（见 `lib/download-quota.ts` 注释、
`research/phase9-operations-governance/DOWNLOAD_LIMITS.md`、
`PHASE10_IMPLEMENTATION_PLAN.md` §A.1）是：

> B2 免费档的日配额是**两条独立的线**：下载带宽 **1 GB/日**；**Class B 事务数 2,500 次/日**（00:00 GMT 重置），触顶后所有下载返回 403 `cap exceeded`。

**官方现行定价页不支持这个表述**：

| 说法 | 官方现行页面 |
|---|---|
| Class B 每天 2,500 次免费 | ❌ 页面写的是 **Class B：Free**（对 pay-as-you-go 客户免费） |
| 每天 2,500 次免费额度 | ✅ 但归属 **Class D**（Outbound Calls / Event Notification），不是 Class B |
| 下载字节 1 GB/日 免费 | ❌ 页面写的是 **免费 egress 上限 = 月均存储的 3 倍**，超出 $0.01/GB（不是每用户 1 GB/日） |
| HEAD 是否计 Class B | ✅ **明确列在 Class B**（`HeadObject`、`b2_get_file_info`）；但 Class B 本身当前是 Free |

### 无法自洽的部分（必须诚实标注）

此前（2026-12-25）实测过 B2 控制台计数器：**「每天下载带宽」** 与 **「每天 B 班交易」**
两个计数器都存在，且直连 / 经 Cloudflare 的等量请求在「B 班交易」上均 **+1**。
这说明控制台确实按 Class B 逐次计数——**但「每日 2,500 次上限、触顶 403」这一行为在现行官方定价页上查不到依据**。

可能的原因（**均未证实**，不得写成结论）：
1. 旧版计费模型（Class B 前 2,500 次/日免费、之后收费）已被新模型（Class A/B/C 免费、Class D 计费）取代；
2. 该 2,500 上限是**免费/试用账户**或控制台「cap」页面的账户级显示，与公开定价页口径不同；
3. 旧文档把 Class D 的 2,500/日误记成了 Class B。

**本机无法进一步核实**：B2 控制台 `secure.backblaze.com` 在本机不可达（curl 403 / 浏览器超时，见既往记录），
且**不得为核实而调用真实 B2 读写**。账户级 cap 的真实状态标记为 **`blocked`**。

---

## 三、对 Phase 10 方向 A 的影响

原方向 A 的立项理由（`PHASE10_IMPLEMENTATION_PLAN.md` §A.1）：

> 「用户可以在几乎不消耗带宽的前提下耗尽**全站共享的事务额度**，影响其他所有用户。」

按现行官方页面：**Class B（下载/HEAD）是免费的，不存在「耗尽全站 Class B 额度 → 全站 403」的公开依据**。
因此：

| 原设计要素 | 复核结论 |
|---|---|
| 「Class B 事务数每天 2,500 次」作为限额阈值 | ❌ 无官方依据 → **不能作为阈值** |
| 「HEAD 计不计 Class B」的口径疑问 | ✅ 官方列表明确 HEAD 属 Class B；但 Class B 免费 → **计费层面已无关紧要** |
| 「耗尽共享事务额度 → 全站不可用」的威胁模型 | ⚠️ 缺乏官方现行依据 → 动机**不成立或大幅减弱** |
| 真正可能产生费用/受限的维度 | **egress 流量**（超出「月均存储 3 倍」后 $0.01/GB）与 **Class D**（Outbound Calls / Event Notification，前 2,500/日免费） |

### 建议

1. **暂停方向 A 的「Class B 每日事务限额」实施**——阈值没有官方依据，做出来就是凭空的数字；
2. 若仍要在事务维度做保护，应立项为「**请求速率/并发限流 + 可观测**」（`b2_usage_hourly` 已有按小时计数，可直接复用），阈值由业务按容量定，而不是引用一个不存在的「2,500/日」；
3. **口径表更新**：`b2_get_file_info` / `HeadObject` 归 Class B、`b2_list_file_names` / `ListObjectsV2` 归 Class C、下载字节走 egress——这张表按官方页面为准；
4. 若业务仍要把「2,500/日」当硬约束，需要**先取得控制台访问权限**（人工查看「每天 B 班交易 / 每天下载带宽」cap 页面）或官方文档书面依据——在此之前不得按该数字实施。

---

## 四、状态总表

| 编号 | 项 | 状态 |
|---|---|---|
| R-1 | Class B 成员清单（含 HEAD）来自官方现行页面 | **已核对**（只读抓取，逐字摘录见 §一） |
| R-2 | 「Class B 2,500 次/日」 | ❌ 官方现行页面不支持（2,500/日属 Class D） |
| R-3 | 「下载带宽 1 GB/日」 | ❌ 官方现行页面为「月均存储 3 倍内免费，超出 $0.01/GB」 |
| R-4 | 账户级 cap / 控制台计数器实际行为 | `blocked`（控制台不可达，且不得消耗真实 B2 额度） |
| R-5 | 方向 A 实施 | **建议暂停**（阈值无依据）；如继续须先由业务重新定义阈值与口径 |
| R-6 | 本机网络可达性 | 已恢复（直连/代理均 200）——本轮取证由此完成 |

---

## 五、生产接触记录

- 真实 B2 写入 / 删除 / 读取：**0 次**
- B2 控制台登录：**0 次**（页面本身不可达）
- 生产数据库、账号、配置修改：**0 次**
- 仅执行了 2 次公开网页只读 GET（`/cloud-storage/transaction-pricing`、`/cloud-storage/pricing`）
