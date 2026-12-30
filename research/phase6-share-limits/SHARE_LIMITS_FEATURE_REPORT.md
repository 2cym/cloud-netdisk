# 分享有效期 + 下载次数上限 · 功能实施报告

- **功能来源**：仓库自身状态 —— `shares.expires_at` 这一列**早就存在**、界面也显示「过期时间」，但创建接口**从来不写它**（分享永远是「永久」），且 `download_count` 只是计数器、**没有上限**；而分享下载的流量按**分享所有者**计费（第四阶段新增的每日下载配额），于是「一个永久链接」= 任何拿到链接的人都能持续消耗所有者的 B2 额度。
- **附带修复**：**S-3**（第四阶段安全审计遗留项）——`HEAD /api/admin/usage/class-b` 此前**完全没有鉴权**，任何人可借此得知埋点开关状态（1 bit）。
- **分支**：`docs/phase4-recheck`（在 `29caedd` 之上）
- **性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
- **生产环境接触**：**0 次**（未合并 main、未推送、未执行生产迁移、未部署、未触碰真实 B2）

---

## 0. 结论

| 项 | 结果 |
|---|---|
| 分享有效期 | 可设置（1 小时 ~ 30 天），**默认「永久」与改动前一致** |
| 下载次数上限 | 可设置（1 ~ 10000 次），**默认不限，与存量分享一致** |
| 上限判定 | **原子语句**（与配额扣减同一套模式），并发下不可能两个都越过上限 |
| 计数口径 | 沿用既有 `isFirstRangeSegment`：断点续传不重复计数 |
| 上游失败 | **归还**已占用的次数（一个字节都没传出去就不该算数） |
| S-3 | HEAD 已与 GET 对齐（`manage_nodes_read`），并纳入护栏 |
| 红绿验证 | 3 轮缺陷态，精确命中 **2 / 1 / 3** 例失败；绿态 **15/15** |
| 全量回归 | Windows **251/251**、Docker 真 Linux **251/251**（含构建，全部 EXIT=0） |

---

## 1. 补上的那个断点

| 位置 | 改动前 | 改动后 |
|---|---|---|
| `shares.expires_at` 列 | 存在于表结构，**创建接口从不写入** → 永远是「永久」 | 创建时可写入，**接口返回实际过期时间** |
| `shares.download_count` | 只是个计数器，**没有上限** | 配合新增的 `max_downloads` 形成硬上限 |
| 复用已有分享时改设置 | **新参数被丢弃**（旧密码/旧设置原样保留） | 新指定的限制与密码**落到同一条分享上** |
| `HEAD /api/admin/usage/class-b` | **无任何鉴权** | 与 GET 同为 `manage_nodes_read` |

「复用时被丢弃」这一条是实现过程中发现的**既有缺陷**：同一文件只保留一条分享，
所以用户改了密码或想加有效期时，接口会返回旧链接、旧设置原封不动——用户会困惑
「我明明改了」。本次一并修正（请求里带了才覆盖，没带就不动）。

---

## 2. 数据模型（迁移 `0016_foamy_sway.sql`）

```sql
ALTER TABLE `shares` ADD `max_downloads` integer;
```

**可空、无默认值** → 存量分享一律为 `NULL` = **不限**，行为零变化，不需要数据迁移。

有效期复用已有的 `expires_at` 列（drizzle 的 timestamp 模式，存**秒**）。

---

## 3. 计量口径

| 场景 | 计数 | 说明 |
|---|---|---|
| 整段下载（无 Range） | +1 | 一次完整下载 |
| 首个分段（`bytes=0-…`） | +1 | 一次新下载的开始 |
| 续传段（起点 > 0） | **不计数** | 沿用既有 `isFirstRangeSegment` 口径 |
| 后缀区间（`bytes=-N`） | **不计数** | 同上 |
| 上游 403 / 412 / 416 | **归还** | 一个字节都没传出去 |

**为什么上限判定与计数必须同一条语句**：若「先查再写」，两个并发请求会各自读到
「还没到上限」而双双放行。本实现用一条带守卫的原子语句：

```sql
UPDATE shares SET download_count = download_count + 1
WHERE id = ? AND (max_downloads IS NULL OR download_count < max_downloads)
RETURNING download_count
```

守卫不满足时该行**不会被更新**、RETURNING 返回空行 → 判定为已达上限，
且计数不增。这与 `lib/download-quota.ts` 的配额扣减是同一套模式。

---

## 4. 接口与界面

| 能力 | 接口 | 界面 |
|---|---|---|
| 创建分享时设有效期/次数上限 | `POST /api/shares`：`expiresInHours`（0=永久，1..720）、`maxDownloads`（省略=不限） | 分享弹窗：有效期下拉（1 小时/1 天/7 天/30 天/永久）+ 下载次数上限输入框 |
| 复用分享时更新限制 | 同上（请求里带了才覆盖） | 再次分享同一文件即生效 |
| 列表展示状态 | `GET /api/shares` 增加 `maxDownloads` / `remainingDownloads` / `status` | 我的分享页：显示「已过期 / 已达下载上限」与「下载 N / M」 |
| 公开页展示原因 | `GET /api/s/{token}` 达上限 → 410 `share_limit_reached`；响应带 `remainingDownloads` | 分享页区分「分享已过期 / 下载次数已达上限 / 文件已被删除」 |
| 后台查看 | `GET /api/admin/shares` 增加上限与状态 | 全站分享页显示「已达上限 / 已过期」 |

**默认值刻意保持「永久 / 不限」**：与改动前完全一致，不静默改变用户既有预期。
界面把两个选项显式摆出来，是否收紧由用户决定。

---

## 5. S-3 修复

```ts
export async function HEAD() {
  const authz = await requirePermission("manage_nodes_read");
  if (!authz.ok) return authz.response;
  ...
}
```

- 泄露的信息原本只有 1 bit（埋点开关是否开启），**原审计判定为「低」且「收益远小于改动风险」**；
- 但它位于**管理路由**上——管理端点无鉴权本身就是不该有的状态，
  且改法只有 3 行、没有任何客户端依赖无鉴权的 HEAD（全仓库无调用方）；
- 因此本次一并修掉，并把 HEAD 的权限纳入护栏，防止将来被摘掉。

---

## 6. 红绿验证（真实捕获输出）

证据：`.audit/phase4/sl-red-green-verification.log`
脚本：`.audit/phase4/run-sl-red-green.ps1`（可重跑）

**方法**：分三轮，每轮**只**把一处生产代码改回缺陷态，跑 `test/share-limits.test.ts`，
记录失败用例；随后恢复并复跑。

### 第 1 轮：去掉「下载次数上限」的守卫

```
not ok  8 - B5 次数上限：达到上限后下载与元数据接口都必须 410
not ok 11 - B8 并发：上限 1 时两个并发下载只能放行一个
# tests 15 / # pass 13 / # fail 2        RED_EXIT=1
```

### 第 2 轮：下载出口不再检查过期

```
not ok  7 - B4 过期分享：下载与元数据接口都必须 410
# tests 15 / # pass 14 / # fail 1        RED_EXIT=1
```

### 第 3 轮：HEAD 去掉鉴权（还原 S-3 缺陷态）

```
not ok 13 - C1 S-3 修复：HEAD /api/admin/usage/class-b 未登录 → 401
not ok 14 - C2 S-3 修复：只读管理员可 HEAD（204/503），普通用户 → 403
not ok 15 - C3 护栏：Class B 路由的 GET / HEAD / POST 都必须有鉴权调用
# tests 15 / # pass 12 / # fail 3        RED_EXIT=1
```

### 绿（恢复后）

```
# tests 15 / # pass 15 / # fail 0        GREEN_EXIT=0
--- 恢复校验 ---
  三个文件均与修复版本逐字一致：True
```

**判别力说明**：三轮失败集**互不相同**——第 2 轮只挂 B4、第 3 轮只挂 C1~C3，
说明这三个用例分别测的是「上限守卫」「过期检查」「HEAD 鉴权」三件事，
没有被别的用例顺带覆盖。

---

## 7. 回归中被抓到的一个问题（真实记录）

全量回归第一次跑出 **251 例中 1 例失败**：`phase4-permission-auth.test.ts` 的
S-1 护栏「Class B 路由的 GET 用 read 权限、POST 用 write 权限」。

**根因**：该护栏把「`export async function POST(` 到**文件末尾**」整段当成 POST 函数体，
而 HEAD 处理器排在 POST 之后、同样使用 `manage_nodes_read`（正是本次 S-3 修复加的），
于是被误判成「POST 用了只读权限」。

**处置**：护栏的**意图**是「每个处理器各自的权限」，因此把切片改成**按处理器精确切分**
（POST 到下一个 `export async function` 为止），并顺手把 HEAD 的鉴权纳入同一个护栏。

**没有削弱护栏**——改完立刻做了反向验证：把 POST 临时改回 `manage_nodes_read`，
护栏用例**如期失败**（且与 POST 行为用例一起恰好 3 例失败，与原 S-1 红绿签名一致），
文件逐字还原后才继续。

> 这条是「改测试的定位方式，不改断言预期值」的典型案例：断言的**意图**没变，
> 变的只是「到哪里为止算这个函数体」，且必须反向证明它仍然咬得住缺陷。

---

## 8. 回归

### Windows（Node v22.24.0）

`.audit/phase4/recheck-windows-regression.log`（**最终提交 `55f3ec2` 上复跑，16:12:11 起**）：

```
TYPECHECK_EXIT=0
# tests 251 / # pass 251 / # fail 0 / # skipped 0
TEST_EXIT=0
```

### Docker 真 Linux（debian:bookworm + Node v22.20.0）

`.audit/phase4/recheck-linux-integration.log`（**最终提交 `55f3ec2` 上复跑，16:16:48 落盘**）：

```
NPM_CI_EXIT=0
TYPECHECK_EXIT=0
# tests 251 / # pass 251 / # fail 0
TEST_EXIT=0
NEXT_BUILD_EXIT=0
OPENNEXT_EXIT=0
DOCKER_LINUX_CHECK_DONE
```

### 用例数量演进

| 阶段 | 用例数 | 增量 |
|---|---|---|
| 每日下载配额功能后（`29caedd`） | 236 | — |
| **分享有效期/次数上限 + S-3 后** | **251** | **+15（限制语义 3 + 集成 9 + S-3 护栏 3）** |

**既有 236 个用例无一失败、无一被跳过。**

---

## 9. 迁移与快照链

- 新增 `0016_foamy_sway.sql`（`ALTER TABLE shares ADD max_downloads integer`），**只加不改**；
- 快照链 **17 条 0 断链**；
- `npx drizzle-kit generate` → `No schema changes, nothing to migrate`；
- **未对生产 D1 执行任何迁移**。

---

## 10. 模块状态

| 模块 | 状态 | 理由 |
|---|---|---|
| 分享有效期 | `integration_tested` | 生产代码实改；真实路由集成用例（B4） |
| 下载次数上限 | `integration_tested` | 原子语句 + 真实并发用例（B5、B8） |
| 计数口径与归还 | `integration_tested` | 续传不重复计数（B6）、失败归还（B7） |
| S-3 修复 | `integration_tested` | 401/403 真实执行（C1、C2）+ 静态护栏（C3） |
| 界面 | `integration_tested` | `next build` + `opennext build` 均 EXIT=0 |
| 迁移与快照链 | `integration_tested` | 链 17 条 0 断链 |
| 生产环境 | `not_run` | 本轮未接触生产 |
| B2 真实额度 | `not_run` | 全程假 S3，真实额度消耗 0 |

---

## 11. 已知边界（如实记录）

1. **默认仍是「永久 / 不限」**：功能给了闸门，但收紧与否是用户/运营的选择；
   界面已把两个选项显式摆出。
2. **达上限的判定依据是「已计数次数」**：若分享带密码，口令错误不计次（计数只在
   真正开始下载时发生）。
3. **计数在响应体开始前占用**：若上游随后失败会归还；但若客户端在**收到响应后**
   主动中断，已计的那次不会退还（B2 侧同样计了这部分字节）。
4. **一次性文件无法分享**：既有语义未改。

---

## 12. 证据文件

| 文件 | 内容 |
|---|---|
| `.audit/phase4/sl-red-green-verification.log` | **红绿验证真实捕获输出**（3 轮缺陷态 + 绿态 + 逐字还原校验） |
| `.audit/phase4/run-sl-red-green.ps1` | 红绿验证脚本（可重跑；含「基线必须干净」「恢复即自检」两道护栏） |
| `.audit/phase4/recheck-windows-regression.log` | Windows 全量回归（251/251） |
| `.audit/phase4/recheck-linux-integration.log` | Docker 真 Linux 全链路（251/251） |
| `.audit/phase4/snapshot-chain-verify.txt` | 快照链复核（17 条 0 断链） |
| `test/share-limits.test.ts` | 新增 15 例 |

---

## 13. 关联文档

- `research/phase5-download-quota/DOWNLOAD_QUOTA_FEATURE_REPORT.md` —— 每日下载配额（份额下载按所有者计费的来源）
- `research/phase4-recheck/README.md` —— 第四阶段复审结论
- `research/phase6-share-limits/README.md` —— 本目录索引
