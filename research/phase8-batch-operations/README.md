# 批量操作 · 交付物索引（README）

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**功能来源**：仓库自身缺口 —— `app/drive/page.tsx` 的列表**完全没有多选能力**，仓库里**不存在任何批量接口**；整理一个装满文件的目录只能逐个点。
**对照物**：phase7 交付的单个「重命名 / 移动」（`lib/file-move.ts`）。批量版**复用同一套守卫 SQL**，而非另起一套判定。
**分支**：`docs/phase4-recheck`
**性质**：真实实现 + 真实执行的红绿验证（六轮）+ 真实执行的双链路回归
**本轮未执行任何生产操作**：未合并 main、未推送、未建 PR、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）、未访问或修改生产 D1

---

## 交付清单

| # | 文件 | 内容 |
|---|---|---|
| 1 | `README.md` | 本文件，索引与结论 |
| 2 | `BATCH_OPERATIONS_FEATURE_REPORT.md` | 实施报告：探针结论、语义层、原子守卫、接口与界面、红绿证据、多节点隔离、回归结果、已知边界 |
| 3 | `SHA256SUMS.txt` | 完整性校验清单（逐项复算 + 全新检出复验） |

---

## 关键数字

| 指标 | 值 | 来源 |
|---|---|---|
| 新增用例 | **19 例**（纯逻辑 4 / 集成 13 / 多节点隔离 2） | `test/file-batch.test.ts` |
| 探针 1：一条 `UPDATE ... IN` 处理批次内同名两条 | **双双通过**（`changes=2`，目标目录留下 2 个同名） | `.audit/phase4/batch-sql-probe.ts` |
| 探针 2：`db.batch()` 语义 | **12 项全 PASS**（顺序执行 / 计一次查询 / 逐条 changes / 单条被挡不回滚 / 真抛错才回滚 / 拒裸 sql） | `.audit/phase4/batch-batch-probe.ts` |
| 红测（M1：ids 不去重） | 19 例中 **6 例失败** | `.audit/phase4/batch-red-green-verification.log` |
| 红测（M2：祖先连带失效） | **2 例失败** | 同上 |
| 红测（M3：单批上限失效） | **1 例失败** | 同上 |
| 红测（M4：同名守卫失效） | **1 例失败** | 同上 |
| 红测（M5：循环检测失效） | **3 例失败** | 同上 |
| 红测（M6：退化成一条 `UPDATE ... IN`） | **2 例失败** | 同上 |
| 绿测 | **19/19**，文件逐字还原，`DEFECT-M` 残留 **0**，无判别力轮次 **0** | 同上 |
| Windows 全量回归 | **296/296**，`TYPECHECK_EXIT=0`，`TEST_EXIT=0`，`# skipped 0` | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | **296/296**，`NPM_CI/TYPECHECK/TEST/NEXT_BUILD/OPENNEXT_EXIT=0` | `.audit/phase4/recheck-linux-integration.log` |
| 迁移 / 快照链 | **无新迁移**；链 **17 条 0 断链**；`generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |
| B2 对象搬迁 | **0 次**（批量移动/删除是纯 D1 元数据操作） | 用例 C1 / C2 |
| 生产环境接触 | **0 次** | — |

> 用例数从 phase7 的 277 增至 **296**（+19）。

---

## 核心结论（一句话版）

**批量移动必须逐条执行**：一条 `UPDATE ... WHERE id IN (...)` 处理**批次内互相同名**的条目时会**双双通过守卫**（探针实测 `changes=2`，目标目录真的留下两个同名）。但逐条不等于 N 次查询 —— 用 `db.batch()` 把 N 条逐条守卫语句打成**一次 D1 查询**，逐条语义成立、成本只算一次。

---

## 关键实现约定（批量接口请求 / 响应形状）

```
POST /api/files/batch
Body: { action: "move" | "delete", ids: string[], targetParentId?: string | null }

200 响应: { ok, action, succeeded, failed,
            results: [{ id, ok, error?, message? }],
            moved | deleted }
400: invalid_request / invalid_parent / move_cycle   ← 整体拒绝，非逐项
逐项错误码: not_found（不存在/别人/回收站）、name_conflict（同名）
```

**逐项结果而非全有全无**：一个条目失败不让其余一起失败（用例 B6）。
**但目标目录本身无效**属整体拒绝（400）—— 前提不成立（用例 B9）。

---

## 刻意不做的事

1. **批量重命名未做** —— 语义不明确（统一改名 vs 加序号 vs 替换模式），不做猜测性设计。
2. **单批上限 1000 为硬上限**，超过整体 400 拒绝，不自动分片 —— 分片会让一次用户操作变成多次部分成功，语义更难解释。
3. **`not_found` 合并多种情况**（不存在/别人的/回收站），不对外区分，避免泄露他人文件是否存在。
4. **无新迁移** —— 批量操作是既有列的既有语义组合，未引入任何 schema 变化。
