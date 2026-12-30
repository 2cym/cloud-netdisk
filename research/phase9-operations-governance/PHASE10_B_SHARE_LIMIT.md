# Phase 10 · 方向 B 实施：分享的用户级「每日创建」上限

**分支**：`feature/phase9-1-quota-bypass-fix`（隔离分支，承接 Phase 9.2）
**范围**：仅实施 `PHASE10_IMPLEMENTATION_PLAN.md` 的**方向 B**（分享创建上限）；方向 A（Class B 事务数限额）**仍未实施**（见 §九 阻塞）。
**与计划文档的关系**：`PHASE10_IMPLEMENTATION_PLAN.md` 仍写「两项均未实施」——为不破坏 Phase 9.2 的 `SHA256SUMS_PHASE9_2.txt`（该文件在其中），**本轮不修改它**；方向 B 的**实施结果与设计修正**以本文件为准。
**生产接触**：0 次。迁移文件已生成到 `drizzle/migrations/`，但**未应用到任何数据库**（生产 `wrangler d1 migrations apply --remote` 未执行，也未在本地 `--local` 之外执行）；未推送、未合并、未部署、未改真实账号。
**状态标注**：`implemented` / `tested` / `independently_verified` / `production_verified` / `blocked`。

---

## 一、实现前发现：计划文档内部矛盾（先证伪，再实施）

`PHASE10_IMPLEMENTATION_PLAN.md` §B.2/§B.4 的原方案是：
「按滚动窗口对 `shares` 做 `COUNT(*)`（`created_at > now - 24h`）」，
§B.5 同时断言「**删除分享不回收名额**」。

**这两条互相矛盾**：`DELETE /api/shares/[id]` 做的是**硬删除**
（`app/api/shares/[id]/route.ts`：`db.delete(shares).where(eq(shares.id, params.id))`），
行真的没了 → 对 `shares` 做 `COUNT(*)` 必然把已删分享排除在计数外 →
用户只要「**创建 → 删除 → 创建**」就能无限腾出名额，上限形同虚设。

**本轮的处置**：改为**独立计数表** `share_create_usage(user_id, day, count)`（UTC 日）。

| 事件 | 是否回收名额 | 理由 |
|---|---|---|
| 删除分享（硬删） | **不回收** | 计数在独立表，与 shares 行无关 |
| 分享过期 | **不回收** | 同上 |
| 复用已有分享（同文件改限制） | **不消耗名额** | 没有新建行；预扣后立即归还 |
| 被拒的请求（守卫拦下） | 不扣名额 | 原子守卫不满足时 RETURNING 空行、计数不变 |
| 跨 UTC 零点 | 归新一日计数 | 与下载配额同一 UTC 日口径（B2 重置时刻） |

**测试证据**：`test/phase10-share-create-limit.test.ts` 的 **C-3** 直接构造「硬删除后
`shares` 表计数为 0 → 若按 shares COUNT 会放行」的现场，断言路由仍返回 429，
且计数表未变。

---

## 二、数据结构

```sql
-- drizzle/migrations/0017_robust_anthem.sql
CREATE TABLE `share_create_usage` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_share_create_usage_day` ON `share_create_usage` (`day`);
--> statement-breakpoint
ALTER TABLE `users` ADD `share_create_limit` integer;
```

- `users.share_create_limit`：`NULL` = 不限（**存量账号零行为变化**）；`0` = 禁止创建；正整数 = 每日（UTC）最多创建多少个新建分享。
- 快照链：`meta/0017_snapshot.json` 的 `prevId` = `meta/0016_snapshot.json` 的 `id`（已校验连续，无分叉）。
- 迁移属于**生产 schema 变更**：**未应用**，等待授权。

---

## 三、原子性（`lib/share-limits.ts`）

```ts
// reserveShareCreate：一条语句完成「判定 + 扣减」
insert(shareCreateUsage).values({ userId, day, count: 1 })
  .onConflictDoUpdate({
    target: [userId, day],
    set: { count: count + 1 },
    setWhere: count + 1 <= limit,
  })
  .returning({ count })
```

- 守卫不满足 → DO UPDATE 被跳过、RETURNING 空行、原计数不变 → **被拒不扣名额**；
- 单语句 → 无读-改-写窗口；并发下不可能两个请求同时越过上限；
- 返回的 `day` 是**实际使用的日键**，归还必须传它（`releaseShareCreate(db, userId, day)`）——
  这是 Phase 9.2 **D-2 的教训**（跨零点日键错配）的复用：`day` 在 `releaseShareCreate` 是必填参数，且静态护栏 C-11 锁定调用点只能传 `reservedDay`。

---

## 四、路由接入（`app/api/shares/route.ts`）

顺序：已有分享（`existing`）→ **复用**（不占名额）→ 否则先**预占名额** →
条件式 INSERT（同文件唯一）→ 若没新建（并发同文件）→ **归还名额** → 复用 →
若插入抛异常 → **归还名额** → 继续抛。

- 主管理员（`isMainAdmin(email)`）整段豁免，**不写计数**；
- `share_create_limit = NULL` → 不读计数也不写计数（零写入，存量行为零变化）；
- 被拒时：`429` + `{"error":"share_create_limit_exceeded","limit":N,"used":M,"day":"YYYY-MM-DD"}`。

---

## 五、管理面

| 位置 | 改动 |
|---|---|
| `app/api/admin/users/[id]/route.ts` | 新 action `set_share_limit`（body `shareCreateLimit: number \| null`）；负数/非数字 → `400 invalid_share_limit`；主管理员目标 → `403 main_admin_protected`（与封禁/降级/配额一致） |
| `lib/audit.ts` | 新审计动作 `userShareLimitUpdate = "user.share_limit.update"`，中文标签「调整分享创建上限」 |
| `app/api/admin/users/route.ts` | 列表新增 `shareCreateLimit`、`shareCreatedToday`（`share_create_usage` 当日计数） |
| `app/admin/users/page.tsx` | 配额弹窗新增「每日分享创建上限」区块（不限勾选 + 次数输入 + 独立保存按钮）；列表行显示「今日分享 N / 上限」 |

> 界面与 API 使用**同一个字段** `share_create_limit`，不存在「界面显示不限、后端却在限」的双口径。

---

## 六、兼容性与回滚

| 项 | 说明 |
|---|---|
| 存量账号 | `share_create_limit` 默认 `NULL` → 不限 → 与改动前**完全一致**（C-1 证明零写入） |
| 回滚 | 不需要改代码：把 `share_create_limit` 置回 `NULL` 即恢复不限；列与新表可保留（不参与任何既有查询） |
| 迁移风险 | 仅 `ADD COLUMN`（可空）与 `CREATE TABLE`，不触碰既有数据 |
| 上线步骤（待授权） | ① 应用迁移 `0017` ② 按账号逐个设置 `share_create_limit`（默认仍不限） ③ 观察 `share_create_usage` |

---

## 七、测试

`test/phase10-share-create-limit.test.ts`（11 例，全绿）：

| 用例 | 覆盖 |
|---|---|
| C-1 | `share_create_limit = NULL` → 不受限且**零写入**（存量零变化） |
| C-2 | 达上限 → `429 share_create_limit_exceeded`，被拒不扣名额、不落库 |
| C-3 | **删除分享不归还名额**（旧「按 shares COUNT」方案的缺陷红态证明） |
| C-4 | 复用已有分享不消耗名额 |
| C-5 | 并发 2 个请求、限额 1 → 恰好 `[201, 429]` |
| C-6 | 同文件并发 + 限额 2 → `[200, 201]` 且计数归还为 1 |
| C-7 | 主管理员豁免（且不写计数） |
| C-8 | `limit = 0` → 禁止创建（429），不写计数 |
| C-9 | 管理 API：写库 + 审计 `user.share_limit.update` + 列表字段 + 负数 400 + 清空为 NULL + 主管理员 403 + 普通用户 403 |
| C-10 | 迁移静态检查（含 `share_create_limit` 与 `share_create_usage`） |
| C-11 | 静态护栏：`releaseShareCreate` 调用只能传预扣返回的 `reservedDay` |

**红绿验证**（`.audit/phase4/p10b-redgreen.ps1`，`RED_GREEN_P10B_OK`）：

| 轮次 | 缺陷态 | 失败用例数 | 恢复后逐字自检 |
|---|---|---|---|
| M9 | 分享路由不接上限（`if (false)`） | 6 | ✅ |
| M10 | 复用时不归还名额 | 2 | ✅ |
| M11 | 原子守卫被抽掉（`1 = 1`） | 4 | ✅ |
| M12 | 管理 API 去掉主管理员保护 | 1 | ✅ |

四道护栏全部生效（基线无 `DEFECT-M`、恢复后逐字自检、残留 grep、每轮至少一例失败）。

---

## 八、回归结果

| 环境 | 结果 | 状态 |
|---|---|---|
| Windows 全量 | **348/348 通过**（Phase 9.2 的 337 + 本轮 11）；双 tsconfig exit 0 | `independently_verified` |
| 真 Linux（WSL `ple-nvme`，Ubuntu 24.04.5 / kernel 6.18.58.1-WSL2，node v22.20.0 / npm 10.9.3） | `npm ci` exit 0；双 tsconfig typecheck exit 0；**348/348 通过**；`next build` exit 0；`opennext build` exit 0（`.open-next/worker.js` 2278 字节） | `independently_verified` |
| 生产迁移 / 生产账号 | **零接触** | `not_run` |

---

## 九、仍未实施 / 仍未验证

| 项 | 状态 | 说明 |
|---|---|---|
| 方向 A · Class B 事务数限额 | `blocked` | 需要 B2 官方计费口径（尤其 HEAD 是否计 Class B）；本轮**本机完全断网**（直连与代理 000），无法核对官方文档；且不得为核实而消耗真实 B2 额度 |
| 生产迁移 `0017` | `blocked` | 需生产迁移授权（本轮只生成迁移文件，未应用） |
| 阈值决策 | 待业务 | 机制已就绪：阈值是 `users.share_create_limit` 逐账号值，默认 `NULL`（不限）；给不给、给多少由管理员决定，无需再改代码 |
| 真 D1 并发语义 | `not_run` | 替身是同步 node:sqlite；正确性依据是「单语句原子」而非本地实测 |
| 管理员界面浏览器渲染 | 未验证 | 只做了 typecheck（`tsc --noEmit` 通过）；未跑浏览器实机 |
| 窗口基线（存量老分享） | 已规避 | 改用 UTC 日计数后，上线当日之前的创建不计入 → 不会出现「上线即超额」 |

---

## 十、交付与哈希清单复算

**提交**：`feature/phase9-1-quota-bypass-fix` 上的 Phase 10-B 提交（标题 `feat(phase10-b): 分享用户级每日创建上限 …`，哈希见 `git log -1`；本文件内不写自身提交哈希，避免自引用失效）。未合并、未推送、未部署。
**清单**：`SHA256SUMS_PHASE10_B.txt`（13 项可入库文件 + 3 项 `.audit/` 本地脚本）

在独立 worktree 的**全新检出**上逐项复算：`checked=13 mismatch=0 missing=3 crlf_files=0`
（缺失全为按设计不入库的 `.audit/` 脚本：`p10b-redgreen.ps1` / `gen-migration-wsl.sh` / `wsl-linux-run.sh`）。

既有三份清单在其各自提交上复算仍 0 失配（Phase 9.2：13/0；Phase 9.1：12/0；Phase 9：12/0）——
历史证据未被覆盖。红绿缺陷标记残留检查：源码无 `DEFECT-M`。

---

## 十一、状态总表

| 编号 | 项 | 状态 |
|---|---|---|
| B-1 | 数据结构（`share_create_limit` + `share_create_usage` + 迁移 0017） | `implemented` + `tested` |
| B-2 | `reserveShareCreate` / `releaseShareCreate` 原子计数 | `implemented` + `tested` |
| B-3 | 创建路由接入（豁免 / 复用归还 / 异常归还） | `implemented` + `tested` |
| B-4 | 管理 API + 审计 + 列表字段 + 界面 | `implemented` + `tested` |
| B-5 | Windows 全量 348/348 | `independently_verified` |
| B-6 | 真 Linux 全量 | `independently_verified`（见 §八） |
| B-7 | 生产迁移应用 | `blocked`（需授权） |
| B-8 | 方向 A | `blocked`（口径需外部核实，本机断网） |
