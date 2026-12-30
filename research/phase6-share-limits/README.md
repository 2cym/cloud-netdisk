# 分享有效期 + 下载次数上限 · 交付物索引（README）

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**功能来源**：仓库自身状态 —— `shares.expires_at` 列存在但**创建接口从不写入**（分享永远「永久」）、`download_count` **无上限**；而分享下载按**所有者**计费（每日下载配额功能），于是「一个永久链接」= 任何人拿到链接就能持续消耗所有者的 B2 额度。
**附带修复**：**S-3** —— `HEAD /api/admin/usage/class-b` 此前完全无鉴权（第四阶段安全审计遗留项）
**分支**：`docs/phase4-recheck`（在 `29caedd` 之上）
**性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
**本轮未执行任何生产操作**：未合并 main、未推送、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）

---

## 交付清单

| # | 文件 | 内容 |
|---|---|---|
| 1 | `README.md` | 本文件，索引与结论 |
| 2 | `SHARE_LIMITS_FEATURE_REPORT.md` | 实施报告：数据模型、计数口径、原子性、接口与界面、S-3 修复、红绿证据、回归中抓到的问题、已知边界 |
| 3 | `SHA256SUMS.txt` | 完整性校验清单（逐项复算 + 全新检出复验） |

---

## 关键数字

| 指标 | 值 | 来源 |
|---|---|---|
| 新增用例 | **15 例**（纯逻辑 3 / 集成 9 / S-3 与静态护栏 3） | `test/share-limits.test.ts` |
| 红测（第 1 轮：去掉上限守卫） | 15 例中 **2 例失败**（B5、B8） | `.audit/phase4/sl-red-green-verification.log` |
| 红测（第 2 轮：下载出口不检查过期） | 15 例中 **1 例失败**（B4） | 同上 |
| 红测（第 3 轮：HEAD 去掉鉴权） | 15 例中 **3 例失败**（C1、C2、C3） | 同上 |
| 绿测 | **15/15**，三个文件逐字还原 `True` | 同上 |
| Windows 全量回归 | **251/251**，`TYPECHECK_EXIT=0`，`TEST_EXIT=0`，`# skipped 0`（最终提交上复跑 16:12:11） | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | **251/251**，`NPM_CI/TYPECHECK/TEST/NEXT_BUILD/OPENNEXT_EXIT=0`（最终提交上复跑 16:16:48） | `.audit/phase4/recheck-linux-integration.log` |
| 迁移 / 快照链 | 新增 `0016`（只加不改）；链 **17 条 0 断链**；`generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |
| 存量分享影响 | **零**（`max_downloads` 为 NULL = 不限；有效期默认永久） | 用例 B9 |
| 生产环境接触 | **0 次** | — |

---

## 变更面

```
# 新增
 lib/share-limits.ts                     | 197 ++++++  ← 有效期/上限语义 + 原子计数与归还
 test/share-limits.test.ts               | 430 ++++++  ← 新增 15 例
 drizzle/migrations/0016_foamy_sway.sql |   1 +      ← ALTER TABLE shares ADD max_downloads

# 改动（分享接口）
 app/api/shares/route.ts                 |  ++++++++  ← 创建时支持有效期/上限；复用时更新；列表返回状态
 app/api/s/[token]/route.ts              |  ++++++    ← 达上限 → 410；返回剩余次数
 app/api/s/[token]/download/route.ts     |  ++++++++  ← 原子占用次数 + 上限拦截 + 失败归还

# 改动（S-3 修复）
 app/api/admin/usage/class-b/route.ts    |  ++++++    ← HEAD 加 requirePermission

# 改动（界面）
 components/ShareDialog.tsx              |  ++++++++  ← 有效期下拉 + 下载次数上限
 app/drive/shares/page.tsx               |  +++++     ← 显示状态与「下载 N / M」
 app/admin/shares/page.tsx               |  ++++++    ← 显示上限与状态
 app/s/[token]/page.tsx                  |  ++++++    ← 区分「已过期 / 已达上限 / 文件不可用」

# 改动（schema / 护栏）
 drizzle/schema.ts                       |  ++        ← shares.max_downloads
 test/phase4-permission-auth.test.ts     |  ++++++    ← 护栏改为按处理器精确切分，并纳入 HEAD 鉴权
```

**未改动下载语义本身**（Range / 206 / 412 / 416 / 缓存头），**未新增权限项**，**未改动 RBAC 表结构**。

---

## Git 状态

```
分支                              提交        状态
main                             ba7ec71     未动 ✅   origin/main 同为 ba7ec71，未推送 ✅
audit/phase4-integration          8553243     未动
fix/phase4-s1-s6-permissions      1ac888f     第四阶段复审全部修复
docs/phase4-recheck               <本轮提交>  复审报告 + 每日下载配额 + 本功能
docs/phase4-research              7559aa6     第四阶段 14 份审计报告
```

---

## 模块状态一览

状态取值：`implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`

| 模块 | 状态 |
|---|---|
| 分享有效期 | `integration_tested` |
| 下载次数上限 | `integration_tested` |
| 计数口径与归还 | `integration_tested` |
| S-3 修复 | `integration_tested` |
| 界面 | `integration_tested` |
| 迁移与快照链 | `integration_tested` |
| 生产环境 | `not_run` |
| B2 真实额度 | `not_run` |

> **本轮无任何模块达到 `production_verified`** —— 未做任何生产操作，状态标注是准确的。

---

## 与前两轮清单的锚定关系

| 清单 | 锚定提交 | 状态 |
|---|---|---|
| `research/phase4-recheck/SHA256SUMS.txt` | `1ac888f` | 在该提交上 20/20 全对；在当前 HEAD 上有 4 项不符（本轮及上一轮合法改动的文件），**属预期** |
| `research/phase5-download-quota/SHA256SUMS.txt` | `29caedd` | 同上：在锚定提交上全对，当前 HEAD 上不符项均为后续合法改动 |
| `research/phase6-share-limits/SHA256SUMS.txt` | 本轮提交 | **当前有效** |

> 原则：**每轮清单锚定自己那一轮的交付提交**；后续提交若继续修改这些源文件，
> 旧清单出现不符是预期行为，不代表清单失效。新旧清单各自可用 `git worktree add`
> 在对应提交上复验。

---

## 复核入口

```powershell
cd F:\cloud

# 单跑本功能的用例（15 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/share-limits.test.ts

# 红绿验证（会临时改回缺陷态再自动还原；含两道护栏）
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-sl-red-green.ps1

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
| 不扩大修改范围 | ✅ 改动全部与「分享限制 / S-3 鉴权」直接相关；**未触碰下载语义本身**（Range/206/412/416/缓存头逐条回归通过） |
