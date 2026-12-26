# 每日下载流量配额 · 交付物索引（README）

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**功能来源**：`docs/pre-deploy-decisions.md` §二「若希望进一步压低 B2 下载配额，可考虑：给下载接口加每用户每日下载流量配额」
**分支**：`docs/phase4-recheck`（在第四阶段复审提交 `1ac888f` 之上）
**性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
**本轮未执行任何生产操作**：未合并 main、未推送、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）

---

## 交付清单

| # | 文件 | 内容 |
|---|---|---|
| 1 | `README.md` | 本文件，索引与结论 |
| 2 | `DOWNLOAD_QUOTA_FEATURE_REPORT.md` | 实施报告：数据模型、计量口径、并发正确性、5 个出口接入、红绿证据、回归、已知边界 |
| 3 | `SHA256SUMS.txt` | 完整性校验清单（逐项复算 + 全新检出复验） |

---

## 关键数字

| 指标 | 值 | 来源 |
|---|---|---|
| 新增用例 | **20 例**（纯逻辑 6 / 5 个出口集成 12 / 静态护栏 2） | `test/download-quota.test.ts` |
| 红测（第 1 轮：配额完全不生效） | 20 例中 **9 例失败** | `.audit/phase4/dq-red-green-verification.log` |
| 红测（第 2 轮：分段按整段计） | 20 例中 **2 例失败**（A3、B4） | 同上 |
| 红测（第 3 轮：分享出口不预扣） | 20 例中 **1 例失败**（B5） | 同上 |
| 绿测 | **20/20**，三个文件逐字还原 `True` | 同上 |
| Windows 全量回归 | **236/236**，`TYPECHECK_EXIT=0`，`TEST_EXIT=0`，`# skipped 0`（最终状态复跑 15:00:45） | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | **236/236**，`NPM_CI/TYPECHECK/TEST/NEXT_BUILD/OPENNEXT_EXIT=0`（最终状态复跑 15:05） | `.audit/phase4/recheck-linux-integration.log` |
| 迁移 / 快照链 | 新增 `0015`（只加不改）；链 **16 条 0 断链**；`generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |
| 存量账号影响 | **零**（默认不限额且不产生任何写入） | 用例 A6 / B11 |
| 生产环境接触 | **0 次** | — |

---

## 变更面

```
# 新增
 lib/download-quota.ts                          | 217 ++++++  ← 配额核心库（原子扣减）
 test/download-quota.test.ts                    | 480 ++++++  ← 新增 20 例
 drizzle/migrations/0015_tiny_zzzax.sql        |  10 ++     ← 建表 + 索引 + 加可空列
 drizzle/migrations/meta/0015_snapshot.json    |  +++

# 改动（接入配额）
 app/api/download/[id]/route.ts                |  ++++++++  ← 直传/中转：签发前预扣、失败归还
 app/api/download/folder/[id]/route.ts         |  ++++++    ← 整包一次预扣
 app/api/s/[token]/download/route.ts           |  ++++++++  ← 按分享所有者计费
 app/api/open/download/[id]/route.ts           |  ++++++++  ← 按令牌所有者计费
 lib/webdav/handler.ts                         |  ++++++++  ← GET 计费、HEAD 不计

# 改动（后台管理）
 app/api/admin/users/route.ts                  |  +++++++   ← 列表返回配额与当日用量
 app/api/admin/users/[id]/route.ts             |  +++++++   ← 新增 set_download_quota 动作
 app/admin/users/page.tsx                      |  ++++++++  ← 配额弹窗 + 今日下载展示
 lib/audit.ts                                  |  ++        ← 审计动作 user.download_quota.update
 drizzle/schema.ts                             |  ++++++    ← users.download_quota_bytes + 新表
 docs/pre-deploy-decisions.md                  |  ++++++    ← 标注该建议已实现
```

**未新增权限项，未改动 RBAC 表结构，未改动任何下载语义（Range / 206 / 412 / 416 / 缓存头）。**

---

## Git 状态

```
分支                              提交        状态
main                             ba7ec71     未动 ✅   origin/main 同为 ba7ec71，未推送 ✅
audit/phase4-integration          8553243     未动
fix/phase4-s1-s6-permissions      1ac888f     第四阶段复审全部修复
docs/phase4-recheck               <本轮提交>  复审报告 + 本功能
docs/phase4-research              7559aa6     第四阶段 14 份审计报告
```

---

## 模块状态一览

状态取值：`implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`

| 模块 | 状态 |
|---|---|
| 每日下载配额核心库 | `integration_tested` |
| 5 个下载出口接入 | `integration_tested` |
| 后台设置配额 / 查看用量 | `integration_tested` |
| 迁移与快照链 | `integration_tested` |
| 生产环境 | `not_run` |
| B2 真实额度 | `not_run` |

> **本轮无任何模块达到 `production_verified`** —— 未做任何生产操作，状态标注是准确的。

---

## 与第四阶段清单的锚定关系（重要，避免误判）

`research/phase4-recheck/SHA256SUMS.txt` **锚定在提交 `1ac888f`**（第四阶段复审交付点），
它记录的是那次交付时各源文件的字节。实测结果：

| 清单 | 校验位置 | 结果 |
|---|---|---|
| phase4 清单 | 全新检出 `1ac888f` | **checked=20 / mismatch=0** ✅ |
| phase4 清单 | 全新检出本功能提交 `78ef98f` | checked=16 / **mismatch=4** |

那 4 项正是本功能**合法修改**的文件：`.gitattributes`、`app/admin/users/page.tsx`、
`app/api/admin/users/route.ts`、`app/api/admin/users/[id]/route.ts`。
**这是预期的**——phase4 交付以 `1ac888f` 为准；本功能的清单是 `phase5-download-quota/SHA256SUMS.txt`。

---

## 复核入口

```powershell
cd F:\cloud

# 单跑本功能的用例（20 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/download-quota.test.ts

# 红绿验证（会临时改回缺陷态再自动还原；含「基线必须干净」护栏）
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-dq-red-green.ps1

# 全量回归
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-windows-recheck.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-linux-recheck.ps1

# 迁移链复核
node .audit\phase4\verify-snapshot-chain.cjs
npx drizzle-kit generate
```

---

## 三条硬性约束的落实

| 约束 | 落实 |
|---|---|
| 不合并 / 不推送 / 不建 PR | ✅ 全部改动在本地分支 `docs/phase4-recheck` |
| 不碰生产 | ✅ 生产迁移、部署、节点、默认节点、埋点开关、D1 读写、Cloudflare 写操作**全部未执行**；B2 额度消耗 0 |
| 不扩大修改范围 | ✅ 改动全部与「下载出口计量」直接相关；**未触碰下载语义本身**（Range/206/412/416/缓存头逐条回归通过） |
