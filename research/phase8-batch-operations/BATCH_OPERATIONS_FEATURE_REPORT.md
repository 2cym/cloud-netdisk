# 批量操作（批量移动 / 批量删除）· 实施报告

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**分支**：`docs/phase4-recheck`
**功能来源**：仓库自身状态 —— `app/drive/page.tsx` 的列表**完全没有多选能力**，仓库里**不存在任何批量接口**；用户整理一个装满文件的目录时只能逐个点。

**对照物**：phase7 刚刚交付了单个文件的「重命名 / 移动」（`lib/file-move.ts` + `PATCH /api/files/[id]`）。批量版**复用同一套守卫 SQL**，而不是另起一套判定 —— 这是本轮最重要的设计约束。

**性质**：真实实现 + 真实执行的红绿验证（六轮）+ 真实执行的双链路回归。
**本轮未执行任何生产操作**：未合并 main、未推送、未建 PR、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）、未访问或修改生产 D1。

---

## 一、为什么这件事不能照搬「一条 UPDATE」

批量移动最自然的写法是：

```sql
UPDATE files SET parent_id = ? WHERE id IN (?, ?, ...)
```

我**没有**直接采用它，而是先写了探针 `.audit/phase4/batch-sql-probe.ts` 把语义钉死。实测结论：

> 一条 `UPDATE ... WHERE id IN (...)` 处理**批次内互相同名**的两条时，**双双通过守卫**（`changes=2`）。
> 事后复查：`SELECT COUNT(*) FROM files WHERE parent_id='t' AND name='same.txt'` 得到 **2** —— 目标目录里真的留下了两个同名条目。

原因：守卫里的 `NOT EXISTS` 子查询只看得见**语句开始时的快照**，看不见同一语句里其它已写入的行。单条 UPDATE 无法感知「同批次内已经有人占了这个名字」。

**因此：批量移动必须逐条执行。** 这直接决定了下面的接口形状。

### 但逐条执行会撞上 D1 的查询预算

逐条 = N 次 D1 查询。虽然 D1 的硬限制是**每次调用 1000 次查询**，但一个 500 文件的目录就会烧掉一半预算。

所以第二轮探针 `.audit/phase4/batch-batch-probe.ts`（v3 定稿，12 项全 PASS）验证了 `db.batch()` 能否既保住逐条语义、又只算一次查询。实测结论：

| 结论 | 证据 |
|---|---|
| `db.batch()` 内语句**顺序执行**，后一条**能看到前一条的写入** | 探针 2.1 / 2.4 |
| batch **计为一次查询**（不受逐次调用上限约束） | 探针 2.2 |
| batch 返回**逐条** `meta.changes`，可取到 | 探针 3.x |
| 某条 `changes=0`（被守卫挡下）**不会**导致整批回滚 | 探针 4.1 → `[1, 0]` |
| batch 内**真抛错**才整批回滚 | 探针 4.2 |
| `db.batch()` **只接受带 `_prepare()` 的 drizzle builder**，拒绝裸 `sql` 模板 | 传裸模板报 `stmt._prepare is not a function` |

于是最终方案是：**用 `db.batch()` 装 N 条逐条的守卫语句** —— 逐条语义成立（一条一个名字判定），成本却是一次 D1 查询。

> 探针自身也出过错，值得记录：初版 INSERT 漏了 `created_at` 列导致失败；断言用 `JSON.stringify` 拍平数组再比较，把正确的 `[1,0]` 误报成 FAIL。**探针的期望值写错比探针的 SQL 写错更常见**——这也是先写探针的价值。

---

## 二、语义层 `lib/file-batch.ts`（196 行）

| 导出 | 职责 |
|---|---|
| `MAX_BATCH_SIZE = 1000` | 单批上限，超过整体拒绝（`invalid_request`） |
| `parseBatchIds` | 校验输入是 `string[]`、**去重但保序**（保序是为了让响应里的 `results` 顺序可预期） |
| `selectTopLevelEntries` | **祖先连带**：某一项的祖先也在选中集合里时，该项归为「随祖先走」，不单独处理 |
| `summarizeBatch` | 从逐项结果汇总 `succeeded` / `failed` |
| `batchErrorStatus` | 错误码 → HTTP 状态码 |

### 祖先连带为什么是必需的

假设用户全选了 `A/` 和 `A/b/`。若两者都各自处理：

- 移动 `A/` 到新目录 → `A/b/` 随 `A/` 一起到了新位置；
- 紧接着再移动 `A/b/` → 它已经被祖先带走了，此时的目标路径计算全部错位。

所以**祖先被选中时，子孙一律不单独处理**（记为 `skipped_by_ancestor` 语义的「随祖先走」）。这不是优化，是正确性要求。用例 A2 + B3 + B5 专门盯这一点。

---

## 三、接口 `POST /api/files/batch`

```
Body: { action: "move" | "delete", ids: string[], targetParentId?: string | null }

200: { ok, action, succeeded, failed,
       results: [{ id, ok, error?, message? }],
       moved | deleted }
400: invalid_request / invalid_parent / move_cycle   ← 整体拒绝
逐项错误码: not_found（不存在/别人/回收站）、name_conflict（同名）
```

**关键设计：逐项结果，而非全有全无。** 一批里有一个文件因为同名冲突失败，不应该把另外 99 个也一起拖下水。用例 B6 明确验证「跨用户条目失败、其余全部成功」。

但**目标目录本身无效**（不存在 / 是文件 / 移进自己的子孙）属于**整体拒绝**（400）——因为那不是「某几项的问题」，而是整批的前提不成立。用例 B9 盯这条分界线。

### 批量删除的子树处理

只对**顶层选中项**调 `collectSubtree`（`lib/file-tree.ts`），连带整棵子树软删；子孙不重复处理。沿用 phase7 已确立的「软删进回收站」语义——**不碰 B2 对象**。

`lib/audit.ts` 新增 `file.batch_delete` / `file.batch_move` 两个审计动作。

---

## 四、界面

| 文件 | 改动 |
|---|---|
| `components/FileCard.tsx` | 新增 `selectable` / `selected` / `onToggleSelect`，渲染复选框 |
| `components/BatchToolbar.tsx` | **新增**：选中数量 + 移动到… / 删除 / 取消选择；`disabled` 态 |
| `components/MoveDialog.tsx` | 改造为**同时服务单个与批量**：传 `file` 走单个接口，传 `fileIds`（长度 > 1）走批量接口 |
| `app/drive/page.tsx` | 接入 `selected` Set、`toggleSelect`、`batchDelete`、`afterBatch`；切换目录/筛选清空选择；成功后清空选择，**失败项保持选中可重试** |

**批量模式不显示名称输入框** —— 批量重命名的语义不明确（是统一改名？还是加序号？），刻意不做，而不是猜一个。

`MoveDialog` 的复用是刻意的：单个移动与批量移动共享「带完整路径的目标目录列表 + 冲突提示」，两边分叉会立刻产生不一致。

---

## 五、红绿验证（六轮，四道护栏）

脚本：`.audit/phase4/run-batch-red-green.ps1`；日志：`.audit/phase4/batch-red-green-verification.log`

| 轮次 | 缺陷态构造 | 失败用例数 |
|---|---|---|
| M1 | `parseBatchIds` 不去重 | **6** |
| M2 | 祖先连带失效（`selectTopLevelEntries` 直接返回全部） | **2** |
| M3 | 单批上限失效 | **1** |
| M4 | 同名守卫失效 | **1** |
| M5 | 循环检测失效 | **3** |
| M6 | 退化成一条 `UPDATE ... id IN (...)` | **2** |
| 绿态 | 全部恢复后 | **19/19 通过，0 失败** |

```
GREEN_EXIT=0  已恢复=True  残留=0  无判别力轮次=0
```

**每轮都至少有一个用例失败，没有一轮是「无判别力」的。** 这正是 phase7 那轮踩过的坑（去掉 UPDATE 的 `is_deleted=0` 守卫，因路由读阶段已拦下回收站条目而测不出）留下的教训。

**六道护栏**（全部通过）：
① 备份时校验基线不含 `DEFECT-M` 残留，含则中止；
② 恢复后**立刻逐字自检**，不一致直接 throw；
③ 跑完 `grep DEFECT-` 确认源码无残留 → 实测 0；
④ 每轮至少一个用例失败，否则脚本非零退出 → 实测 0 个「无判别力轮次」。

> M6 的缺陷构造返工过一次：初版写成 `&&` 短路表达式，根本构造不出「一条 UPDATE 处理整批」的形态，测不出东西。改成「用一条 `db.update(files).set(...).where(sql\`id IN (...)\`)` 替换逐条 map」后，它才真正咬住 —— 这本身就是「缺陷要有判别力」的一个实例。

---

## 六、多节点隔离（用户的硬性要求）

用例 C1 / C2 专门覆盖「改动存储读写路径时，多节点必须没有 BUG」：

- **C1**「批量移动后，文件仍留在原节点」：断言 `nodeId` / `r2Key` **不变**，且**其它节点收到零请求**（给每个节点独立假 S3，按请求计数比对）。批量移动是纯 D1 元数据操作，**绝不应**触发任何跨节点对象搬迁。
- **C2**「批量删除不触碰 B2」：对象仍在原节点，D1 里只改标记位。
- **B13** 额外验证「批量移动后仍可正常下载」——批量改动不会破坏既有读取链路。

即：**文件只存在于它所属节点、读取不跨节点、不静默回退兜底桶**，且**某节点不出问题不影响其它节点**（假 S3 逐节点独立，请求计数可分辨）。

---

## 七、回归结果

| 链路 | 结果 | 证据文件 |
|---|---|---|
| Windows 全量 | `# tests 296` / `# pass 296` / `# fail 0` / `# skipped 0`，`TYPECHECK_EXIT=0`，`TEST_EXIT=0` | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux 全链路 | `# tests 296` / `# pass 296` / `# fail 0`，`NPM_CI_EXIT=0` / `TYPECHECK_EXIT=0` / `TEST_EXIT=0` / `NEXT_BUILD_EXIT=0` / `OPENNEXT_EXIT=0` | `.audit/phase4/recheck-linux-integration.log` |
| 迁移快照链 | 无新迁移；`entries=17` 断链 **0**；`drizzle-kit generate` → `No schema changes` | `.audit/phase4/snapshot-chain-verify.txt` |

用例数从 phase7 的 277 增至 **296**（+19，即本轮新增）。

> Docker 回归采用**实时只读挂载** `F:/cloud:/src:ro`，运行期间**未修改仓库任何文件**。

---

## 八、已知边界（刻意不做的事）

1. **批量重命名未做** —— 语义不明确（统一改名 vs 加序号 vs 替换模式），不做猜测性设计。
2. **单批上限 1000 是硬上限**，超过整体 400 拒绝，不做自动分片 —— 分片会让「一次用户操作」变成多次部分成功，语义更难解释。
3. **`not_found` 合并了多种情况**（不存在 / 别人的 / 已在回收站），对外不区分，避免泄露他人文件是否存在。
4. **无新的迁移** —— 批量操作是既有列的既有语义组合，没有引入任何 schema 变化。

---

## 九、证据索引

| 证据 | 路径（`.audit/` 为本地证据，按设计不入库） |
|---|---|
| 单条 UPDATE 守卫失效探针 | `.audit/phase4/batch-sql-probe.ts` |
| `db.batch()` 语义探针（12 项） | `.audit/phase4/batch-batch-probe.ts` |
| 红绿脚本 + 日志 | `.audit/phase4/run-batch-red-green.ps1`、`batch-red-green-verification.log` |
| Windows 回归日志 | `.audit/phase4/recheck-windows-regression.log` |
| Docker Linux 回归日志 | `.audit/phase4/recheck-linux-integration.log` |
| 快照链校验 | `.audit/phase4/snapshot-chain-verify.txt` |

**生产环境接触：0 次。B2 额度消耗：0。**
