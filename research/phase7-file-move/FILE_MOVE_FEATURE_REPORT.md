# 文件重命名 / 移动 · 实施报告

**项目**：`cloud-netdisk`（Cloudflare Workers + Next.js 14 + D1 + Backblaze B2）
**分支**：`docs/phase4-recheck`
**性质**：真实实现 + 真实执行的红绿验证 + 真实执行的双链路回归
**本轮未执行任何生产操作**：未合并 main、未推送、未建 PR、未执行生产迁移、未部署、未触碰真实 B2（额度消耗 0）、未访问或修改生产 D1

---

## 一、为什么做这个功能

功能方向来自**仓库自身状态**，不是凭空设想。勘察发现网盘在 Web 端存在一处**功能性缺失**与**三处真实缺陷**：

| # | 问题 | 位置 | 性质 |
|---|---|---|---|
| 1 | **完全不能移动文件/文件夹** | `PATCH /api/files/[id]` 只接受 `name` | 功能缺失 |
| 2 | 重命名**可以撞名** | 同上：无任何同名判定 | 数据完整性缺陷 |
| 3 | **回收站里的条目也能被改名** | 同上：读阶段缺 `isDeleted` 检查 | 语义缺陷 |
| 4 | **新建文件夹可以重名** | `POST /api/files`：无任何同名判定 | 数据完整性缺陷 |

对照佐证：

- `lib/webdav/handler.ts` 的 `onMove` **早已实现 WebDAV MOVE**（含循环检测、覆盖语义）——说明「移动」是产品既定能力，只是 Web 端与开放 API 侧长期缺失。
- `app/api/open/files/route.ts` 的 `PATCH` 也有移动能力（桌面端拖拽），但它的同名判定用的是**精确匹配**（`eq(files.name, nextName)`），与 WebDAV 的 `lower()` 口径不一致——`报告.txt` 与 `报告.TXT` 能在同一目录共存。
- `app/api/files/route.ts` 的 `POST`（Web 端新建文件夹）**连查都没查**，直接 INSERT。

于是本轮的任务定为：**把「重命名 + 移动」补齐到 Web 端，并把三处同名/回收站语义统一到同一口径。**

---

## 二、数据模型

**无新增表、无新增列、无迁移。**

移动与改名都是 `files` 表已有的两列在变：

| 列 | 含义 |
|---|---|
| `parent_id` | 父目录 id；`NULL` = 根目录 |
| `name` | 条目名 |

这一选择有一个重要后果：**移动是纯 D1 元数据操作，完全不触碰 B2**。

`r2_key` 的形态是 `users/{userId}/{fileId}/{safeName}`（`lib/storage.ts` 的 `storageKey`），其中的 `fileId` 是**不可变**的，而 `r2_key` 是**存库**的字段。所以改名与移动都不需要重写对象：

- 文件仍留在**它原本所属的存储节点**上（`node_id` 不变）；
- 对象键不变（`r2_key` 不变）；
- **不存在跨节点搬迁**，也就不存在「搬到一半失败、文件卡在两个节点之间」这类故障态。

---

## 三、语义层：`lib/file-move.ts`

把判定规则抽成独立纯逻辑模块，理由与 `lib/storage-node-policy.ts` 相同：**最容易出错的不是网络调用，而是判定规则**。移动涉及三类判定，任何一类判错都会悄悄把文件树搞坏。

### 3.1 名称合法性（`validateName`）

拒绝：

- 首尾空白之外还要 **trim**（留着会造成「看起来同名其实不同名」）；
- 路径分隔符 `/` 与 `\`（会破坏 WebDAV 的路径层级）；
- 控制字符（会污染 `Content-Disposition` 等响应头）；
- `.` 与 `..`（WebDAV 路径语义里的特殊目录）；
- 超过 255 字符。

### 3.2 目标目录合法性（`assertUsableParent`）

`parentId = null` → 根目录，恒可用。否则目标目录必须**存在、属于同一用户、是文件夹、未删除**。

> 注意「不属于同一用户」也归为 `invalid_parent`（400），而不是 404 —— 与既有接口的「拿不到就当不存在」口径不同，这里刻意区分，因为 404 会让客户端以为可以重试。

### 3.3 循环检测（`assertNoCycle`）

把文件夹移动到**它自己**或**它的子孙目录**会让树成环，之后任何一次「收集子树」（`lib/file-tree.ts` 的 `collectSubtree`）都会无限循环——整个目录会从界面上消失，且删除/恢复等操作随之失效。

判定方式：从目标目录沿 `parent_id` 一路向上收集祖先，若祖先链里出现被移动的条目本身，则目标目录就在它的子树里。

### 3.4 同名判定（`findNameConflict`）

只统计同时满足以下全部条件的条目：**同一用户 + 未删除 + 同目录 + 名字大小写不敏感相同**。

- 大小写不敏感 → 与 WebDAV `findChild` 的既有口径一致（Windows 客户端不区分大小写）；
- 未删除 → 回收站里的同名条目不构成冲突；
- 别的用户 → 不构成冲突。

---

## 四、原子性：守卫写在语句里，不做「先查后写」

### 4.1 为什么不能先查后写

「查一下目标目录有没有同名 → 没有就写入」存在一个**读-改-写窗口**：两个并发请求会双双通过检查，最终落库两个同名条目。典型触发场景是用户双击「移动」按钮，或桌面端同时发起两个拖拽请求。

**应用层的事前检查不能替代数据库层的约束。** 正确做法是把判定写进语句本身，让写锁串行化把「判」与「写」变成同一个原子步骤。

### 4.2 实现

守卫 SQL 集中在 `lib/file-move.ts`，**由生产代码与测试共用同一份定义**（`guardedMoveUpdate` / `guardedCreateInsert`），避免三处路由各写一遍后漂移。

条件式 UPDATE：

```sql
UPDATE files
   SET name = ?, parent_id = ?, updated_at = ?
 WHERE id = ? AND user_id = ? AND is_deleted = 0
   AND NOT EXISTS (
     SELECT 1 FROM files c
      WHERE c.user_id = ? AND c.id <> ? AND c.is_deleted = 0
        AND c.parent_id IS ? AND lower(c.name) = lower(?)
   )
```

条件式 INSERT：

```sql
INSERT INTO files (...)
SELECT ?, ?, ?, ?, ?, 0, ?, ?
 WHERE NOT EXISTS (
   SELECT 1 FROM files c
    WHERE c.user_id = ? AND c.is_deleted = 0
      AND c.parent_id IS ? AND lower(c.name) = lower(?)
 )
```

`changes = 0` 即表示守卫挡下（同名冲突 / 条目已被删除），路由据此返回 409。

### 4.3 两个关键实现细节（都是踩过坑换来的）

**① 子查询绝不能引用被更新的行。**

最初把目标目录写成相关子查询 `c.parent_id IS files.parent_id`（引用被更新行的 `parent_id`）。**SQL 探针直接否掉了这个写法**：用例「移到根目录并改名 `a.txt`，根目录已有 `a.txt`」期望 `changes = 0`（被挡），实际得到 `changes = 1`（放行）——SQLite 求值相关子查询时读到的是**已被 SET 改写的值**，比较因此失效。

修法：子查询**完全不引用外层被更新行**，目标父目录与目标名一律走**绑定参数**，只用 `c.id <> ?` 排除自身。

**② `parent_id IS ?` 而不是 `= ?`。**

根目录的 `parent_id` 是 `NULL`。`NULL = NULL` 在 SQL 里是 **NULL（不成立）**，用 `=` 会让根目录下的同名冲突**完全检测不到**。`IS` 才是 NULL 安全的相等。

### 4.4 探针先行

在写生产代码之前，先用 `node:sqlite` 写了三份探针（`.audit/phase4/mv-sql-probe.ts`、`mv-sql-probe2.ts`、`mv-sql-probe3.ts`、`mv-insert-probe.ts`），把守卫语句的语义逐条钉死：同名判定、跨用户隔离、回收站不参与、并发恰好放行一个、根目录 NULL 语义。

探针 v1/v2 各有**一处期望值写错**（不是 SQL 错），v3 修正后全部通过——这正是「先探针后实现」的价值：把「我以为的语义」和「SQLite 的真实语义」的差异提前暴露，而不是等集成测试失败时再猜。

---

## 五、接口变更

### 5.1 `PATCH /api/files/[id]`（Web 端）—— 重命名 + 移动

请求体（两个字段可同时给，也可只给一个）：

```jsonc
{ "name": "新名称", "parentId": "目标目录 id" }  // parentId 显式传 null = 移到根目录
```

| 场景 | 状态码 | 错误码 |
|---|---|---|
| 成功 | 200 | — |
| 条目不存在 / 不属于当前用户 | 404 | `not_found` |
| 条目在回收站里 | 409 | `file_deleted` |
| 目标目录不存在 / 不属于当前用户 / 不是文件夹 | 400 | `invalid_parent` |
| 移动到自己或自己的子孙 | 400 | `move_cycle` |
| 目标位置已有同名条目 | 409 | `name_conflict` |
| 名称非法 | 400 | `invalid_name` |
| 什么都没改 | 400 | `nothing_to_update` |

成功响应额外返回 `renamed` / `moved` 布尔，便于调用方判断发生了什么。

### 5.2 `POST /api/files`（Web 端新建文件夹）

- 父目录不存在 / 不是文件夹 → 404 `invalid_parent`
- 名称非法 → 400 `invalid_name`
- **目标位置已有同名条目 → 409 `name_conflict`**（此前完全无此判定）

### 5.3 `PATCH /api/open/files`（开放 API）—— 口径对齐

修复了既有实现的两处问题：

1. **同名判定改为大小写不敏感**（此前是精确匹配，`报告.txt` 与 `报告.TXT` 可共存）；
2. **写入改为条件式 UPDATE**（此前是「先查后写」，有并发窗口）；
3. 顺带获得回收站保护（此前读阶段已有 `isDeleted` 检查，保持不变）。

`POST /api/open/files`（新建文件夹）同样改为条件式 INSERT。

### 5.4 `GET /api/folders/tree` —— 返回 `path`

「移动到」对话框需要让用户区分**不同分支下的同名文件夹**，只给名字分不清。新增 `path` 字段：根到当前节点的名称路径数组，由服务端一次性组装。

### 5.5 审计

新增三个动作（`lib/audit.ts`）：`file.rename` / `file.move` / `file.rename_move`，后台审计页可直接展示。

---

## 六、界面

### 6.1 `components/MoveDialog.tsx`（新增）

- **名称输入框**（预填当前名，上限 255）；
- **目标目录选择**：用**带完整路径的扁平列表**而非嵌套树——同名文件夹可能出现在不同分支，只给名字用户分不清；
- **自动排除不可选目标**：移动文件夹时，其自身与所有子孙目录从候选中剔除（后端也会拦，这是体验层的第一道防线）；
- **冲突提示**：服务端返回 409 `name_conflict` 时，直接显示错误文案，**不在前端「猜」一个名字覆盖过去**（那会静默改变用户的意图）。

### 6.2 `components/FileCard.tsx` / `app/drive/page.tsx`

- FileCard 操作区新增「重命名 / 移动」按钮（铅笔图标）；
- 移动成功后刷新列表并通知侧边栏树刷新（沿用既有的 `folders:refresh` 事件机制）；
- 新建文件夹遇到 409 时用 `window.alert` 告知原因，而不是静默失败。

---

## 七、测试与红绿验证

### 7.1 用例结构（`test/file-move.test.ts`，26 例）

| 层 | 范围 | 例数 |
|---|---|---|
| A. 纯逻辑 | 名称合法性、目标目录判定、循环判定、同名判定、HTTP 映射、**生产守卫 SQL 本身** | 8 |
| B. 集成 | 真实路由 + 真实 node:sqlite + 假 S3：移动、改名、守卫、回收站、跨用户、并发、目录树 path | 16 |
| C. 多节点隔离 | 移动不触碰 B2：nodeId/r2Key 不变、读取不跨节点 | 2 |

### 7.2 红绿验证（`.audit/phase4/mv-red-green-verification.log`）

分五轮，每轮**只把一处生产代码改回缺陷态**，跑全量用例，记录失败用例，随后恢复并复跑。

| 轮次 | 缺陷点 | 捕获的失败用例 | 失败数 |
|---|---|---|---|
| 1 | 同名判定改成大小写敏感 | A2、A5 | 2 |
| 2 | 循环检测失效 | A4、B7 | 2 |
| 3 | 回收站守卫从 UPDATE 里去掉 | **A7** | 1 |
| 4 | 新建文件夹的同名守卫失效 | A8、B1、B2、B6、B14 | 5 |
| 5 | 路由不再检查回收站 | B10 | 1 |

绿态：**26/26 通过**；两个文件与修复版本**逐字一致** `True`；源文件 **0 处 DEFECT 残留**。

### 7.3 一次「护栏失效」的发现与修复（重要）

**第一版红绿脚本的第 3 轮没有捕获到任何失败用例**（`RED_EXIT=0`）。这不是缺陷不存在，而是**护栏没咬住**：

- 第 3 轮把 UPDATE 语句里的 `is_deleted = 0` 守卫去掉；
- 但路由的**读阶段**已经拦下了回收站条目（`if (row.isDeleted) → 409`）；
- 于是即便写阶段的守卫失效，请求仍然被读阶段挡住 → 用例 B10 依然通过 → **测不出写阶段守卫的价值**。

这暴露了用例设计的盲区：**B10 覆盖的是「读阶段检查」，不是「写阶段守卫」**。而写阶段守卫防的是 **TOCTOU**——条目在读取之后、写入之前被软删除。

修法（两处）：

1. **把守卫 SQL 抽到 `lib/file-move.ts`，生产代码与测试共用同一份定义**。这样「守卫语义」本身成为可测对象，而不是只能通过路由间接观测。
2. **新增两个直接测守卫 SQL 的用例**：
   - `A7`：直接跑 `guardedMoveUpdate`，断言对 `is_deleted = 1` 的行 `changes = 0`、名字不变、**未被复活**；
   - `A8`：直接跑 `guardedCreateInsert`，断言第二次同名插入 `changes = 0`、同名行数只增加 1。

并给红绿脚本加了**第四道护栏**：每一轮都必须至少有一个用例失败，否则脚本以非零退出码报错——避免「判别力不足」的轮次被静默放过。

> 这次经历印证了一条通用纪律：**红绿验证里「某轮 0 个用例失败」不是「这处代码没问题」，而是「这处缺陷没有对应的判别力」**，必须补用例或换缺陷点。

### 7.4 多节点隔离验证（用户的硬性要求）

用户要求：改动存储相关路径时，必须验证「文件只存在于它所属节点、读取不跨节点、不静默回退兜底桶」，单节点测试通过不算数。

本功能的移动**不触碰 B2**，但这恰恰需要被证明而不是被断言。两个用例（C1 / C2）用两个**各自独立的假 S3 实例**（节点 A / 节点 B，桶空间彼此隔离）验证：

- 移动后 `node_id` 与 `r2_key` **逐字不变**；
- 节点 B **零请求**（移动期间不向其它节点发起任何调用）；
- 对象**只在节点 A 的桶里**，节点 B 的桶里查不到；
- **直传路径**：302 的 `Location` 必须指向节点 A 的 endpoint；
- **中转路径**（`?proxy=1`）：请求必须打到节点 A 的假服务，节点 B 请求计数不变；
- C2 额外验证：节点 B 上的文件移动后仍只在节点 B，**不漂移到默认节点**。

---

## 八、双链路回归

| 链路 | 结果 | 日志 |
|---|---|---|
| Windows（Node v22.24.0） | typecheck `0`；test **277/277**；`TEST_EXIT=0`；`# skipped 0` | `.audit/phase4/recheck-windows-regression.log` |
| Docker 真 Linux（debian:bookworm + node v22.20.0） | `NPM_CI_EXIT=0`、`TYPECHECK_EXIT=0`、test **277/277**、`NEXT_BUILD_EXIT=0`、`OPENNEXT_EXIT=0` | `.audit/phase4/recheck-linux-integration.log` |

回归基线 251 例 → 本轮新增 26 例 = **277 例**。

Docker 回归为**实时只读挂载** `F:/cloud:/src:ro`，运行期间未修改仓库任何文件。

---

## 九、已知边界与未做的事

| 项 | 说明 |
|---|---|
| **无迁移** | 本功能不需要新增表或列。`drizzle-kit generate` 结果仍为 `No schema changes`。 |
| **无生产验证** | 未部署、未执行生产迁移、未访问生产 D1、B2 额度消耗 0。所有模块状态最高只到 `integration_tested`。 |
| **不支持批量移动** | 本轮只做单个条目的移动/改名。多选批量移动是独立功能，未实现。 |
| **移动不改 B2 对象** | 改名后对象键里的文件名部分与 `name` 不再一致（`r2_key` 保持原值）。这是**刻意的**：改名不应触发对象搬迁。下载时的文件名来自 DB 的 `name`（`contentDisposition(row.name)`），用户看到的仍是新名字。 |
| **WebDAV 与开放 API 口径已统一，但未改 WebDAV** | `lib/webdav/handler.ts` 的 `onMove` 本来就有移动能力，其覆盖语义（`overwrite` 头）与本轮的「同名 → 409」不同，这是 WebDAV 协议要求，**刻意保留差异**。 |
| **回收站条目不可移动** | 回收站里的条目若要改位置，需先恢复。这是刻意的：回收站是「删除」的暂存区，在那里重排位置没有意义。 |

---

## 十、复现入口

```powershell
cd F:\cloud

# 单跑本功能的用例（26 例）
node --experimental-test-module-mocks --import ./test/register.mjs --test test/file-move.test.ts

# 红绿验证（临时改回缺陷态再自动还原；含四道护栏）
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-mv-red-green.ps1

# 全量回归
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-windows-recheck.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .audit\phase4\run-linux-recheck.ps1

# 迁移链复核（本轮无新迁移，链应保持不变）
node .audit\phase4\verify-snapshot-chain.cjs
npx drizzle-kit generate
```
