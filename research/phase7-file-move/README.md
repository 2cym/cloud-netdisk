# 文件重命名 / 移动 · 交付物索引（README）

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**功能来源**：仓库自身状态 —— Web 端 `PATCH /api/files/[id]` **只接受 `name`，完全不能移动文件/文件夹**；且重命名**可撞名**、**回收站里的条目也能被改名**、`POST /api/files` 新建文件夹**连重名都不查**。对照物是 `lib/webdav/handler.ts` 的 `onMove` 早已实现 WebDAV MOVE —— 「移动」是产品既定能力，只是 Web 端长期缺失。
**分支**：`docs/phase4-recheck`
**性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
**本轮未执行任何生产操作**：未合并 main、未推送、未建 PR、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）、未访问或修改生产 D1

---

## 交付清单

| # | 文件 | 内容 |
|---|---|---|
| 1 | `README.md` | 本文件，索引与结论 |
| 2 | `FILE_MOVE_FEATURE_REPORT.md` | 实施报告：数据模型、语义层、原子守卫、接口与界面、红绿证据、多节点隔离、回归结果、已知边界 |
| 3 | `SHA256SUMS.txt` | 完整性校验清单（逐项复算 + 全新检出复验） |

---

## 关键数字

| 指标 | 值 | 来源 |
|---|---|---|
| 新增用例 | **26 例**（纯逻辑 8 / 集成 16 / 多节点隔离 2） | `test/file-move.test.ts` |
| 红测（第 1 轮：同名判定改成大小写敏感） | 26 例中 **2 例失败**（A2、A5） | `.audit/phase4/mv-red-green-verification.log` |
| 红测（第 2 轮：循环检测失效） | **2 例失败**（A4、B7） | 同上 |
| 红测（第 3 轮：回收站守卫从 UPDATE 去掉） | **1 例失败**（A7） | 同上 |
| 红测（第 4 轮：新建文件夹同名守卫失效） | **5 例失败**（A8、B1、B2、B6、B14） | 同上 |
| 红测（第 5 轮：路由不再检查回收站） | **1 例失败**（B10） | 同上 |
| 绿测 | **26/26**，两个文件逐字还原 `True`，`DEFECT` 残留 **0** | 同上 |
| Windows 全量回归 | **277/277**，`TYPECHECK_EXIT=0`，`TEST_EXIT=0`，`# skipped 0` | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | **277/277**，`NPM_CI/TYPECHECK/TEST/NEXT_BUILD/OPENNEXT_EXIT=0` | `.audit/phase4/recheck-linux-integration.log` |
| 迁移 / 快照链 | **无新迁移**；链 **17 条 0 断链**；`generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |
| 全新检出复验 | `checked=14 mismatch=0 missing=7 crlf_files=0`（7 个缺失全是 `.audit/` 本地证据，按设计不入库） | `.audit/phase4/verify-phase7-fresh.ps1` |
| B2 对象搬迁 | **0 次**（移动/改名是纯 D1 元数据操作，`node_id` / `r2_key` 不变） | 用例 C1 / C2 |
| 生产环境接触 | **0 次** | — |

> **全新检出复验**说明：清单用 `git worktree add --detach` 开了一个**全新检出**逐项复算，
> 结果为 14 项全部一致、0 项不符、0 个文件含 CRLF。
> 这证明根 `.gitattributes` 的行尾锁定生效——同一份清单在 Windows 与 Linux 上都能复算，
> 不需要关闭 `core.autocrlf`。

---

## 变更面

```
# 新增
 lib/file-move.ts                       | 330 ++   ← 语义层（名称/目标目录/循环/同名）+ 共用守卫 SQL
 components/MoveDialog.tsx              | 240 ++   ← 重命名 / 移动对话框（带路径的目标目录选择）
 test/file-move.test.ts                 | 700 ++   ← 新增 26 例

# 改动（Web 端接口）
 app/api/files/[id]/route.ts            | +++++   ← PATCH 支持移动；回收站保护；原子守卫；审计
 app/api/files/route.ts                 | +++++   ← 新建文件夹：名称校验 + 同名守卫（原子 INSERT）
 app/api/folders/tree/route.ts          |  ++     ← 返回 path（同名文件夹需要完整路径区分）

# 改动（开放 API，对齐口径）
 app/api/open/files/route.ts            | +++++   ← 同名判定改大小写不敏感；写入改原子守卫

# 改动（界面）
 components/FileCard.tsx                |  ++     ← 新增「重命名 / 移动」入口
 app/drive/page.tsx                     |  ++     ← 移动后刷新列表与侧边栏；新建冲突提示

# 改动（审计）
 lib/audit.ts                           |  ++     ← file.rename / file.move / file.rename_move
```

**无新增表、无新增列、无迁移**（`drizzle-kit generate` → `No schema changes`）。
**未改动下载语义本身**（Range / 206 / 412 / 416 / 缓存头），**未新增权限项**，**未改动 RBAC 表结构**。

---

## Git 状态

```
分支                              提交        状态
main                             ba7ec71     未动 ✅   origin/main 同为 ba7ec71，未推送 ✅
fix/phase4-s1-s6-permissions      1ac888f     未动
docs/phase4-research              7559aa6     未动
docs/phase4-recheck               <本轮提交>  复审报告 + 每日下载配额 + 分享限制 + 本功能
```

---

## 模块状态一览

状态取值：`implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`

| 模块 | 状态 |
|---|---|
| 重命名（Web 端） | `integration_tested` |
| 移动（Web 端） | `integration_tested` |
| 同名冲突判定（三处口径统一） | `integration_tested` |
| 循环检测 | `integration_tested` |
| 回收站保护 | `integration_tested` |
| 开放 API 口径对齐 | `integration_tested` |
| 界面（对话框 / 入口 / 提示） | `integration_tested` |
| 多节点隔离（移动不触碰 B2） | `integration_tested` |
| 生产环境 | `not_run` |
| B2 真实额度 | `not_run` |

> **本轮无任何模块达到 `production_verified`** —— 未做任何生产操作，状态标注是准确的。

---

## 与前几轮清单的锚定关系

| 清单 | 锚定提交 | 状态 |
|---|---|---|
| `research/phase4-recheck/SHA256SUMS.txt` | `1ac888f` | 在该提交上 20/20 全对；在当前 HEAD 上有 4 项不符（后续合法改动），**属预期** |
| `research/phase5-download-quota/SHA256SUMS.txt` | `29caedd` | 同上 |
| `research/phase6-share-limits/SHA256SUMS.txt` | `8ef19d4` | 同上 |
| `research/phase7-file-move/SHA256SUMS.txt` | 本轮提交 | **当前有效** |

> 原则：**每轮清单锚定自己那一轮的交付提交**；后续提交若继续修改这些源文件，
> 旧清单出现不符是预期行为，不代表清单失效。新旧清单各自可用 `git worktree add`
> 在对应提交上复验。

---

## 复核入口

```powershell
cd F:\cloud

# 单跑本功能的用例（26 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/file-move.test.ts

# 红绿验证（会临时改回缺陷态再自动还原；含四道护栏）
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-mv-red-green.ps1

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
| 不扩大修改范围 | ✅ 改动全部与「重命名 / 移动 / 同名与回收站语义」直接相关；**未触碰下载语义本身**（Range/206/412/416/缓存头逐条回归通过） |

---

## 本轮的一个方法论收获

红绿验证第一版的**第 3 轮 0 个用例失败**——那不是「这处代码没问题」，而是**「这处缺陷没有对应的判别力」**：

第 3 轮把 UPDATE 语句里的 `is_deleted = 0` 守卫去掉，但路由的**读阶段**已经拦下回收站条目，于是用例照样通过，测不出写阶段守卫的价值（它防的是 TOCTOU：条目在读取之后、写入之前被软删除）。

修法两步：把守卫 SQL 抽到 `lib/file-move.ts` 供生产代码与测试**共用同一份定义**，再新增两个直接测守卫 SQL 的用例（A7 / A8）；并给红绿脚本加了第四道护栏——**每一轮都必须至少有一个用例失败**，否则脚本以非零退出码报错。

详见 `FILE_MOVE_FEATURE_REPORT.md` 第 7.3 节。
