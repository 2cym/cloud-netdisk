# Phase 10-B 安全预审报告：`0017_robust_anthem.sql`

**审查对象**：`drizzle/migrations/0017_robust_anthem.sql`
**审查方式**：只读静态审查，**未应用到任何数据库**，未消耗真实 B2 额度
**审查日期**：2026-12-29

---

## 一、迁移内容逐条审查

### 1.1 创建 `share_create_usage` 表

```sql
CREATE TABLE `share_create_usage` (
    `user_id` text NOT NULL,
    `day` text NOT NULL,
    `count` integer DEFAULT 0 NOT NULL,
    PRIMARY KEY(`user_id`, `day`),
    FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
```

| 检查项 | 结果 | 说明 |
|--------|------|------|
| 表名 | ✅ | `share_create_usage`，与测试 C-10 的断言一致 |
| 主键 `(user_id, day)` | ✅ | 保证每用户每 UTC 日只有一行计数，天然防重复 |
| `count` DEFAULT 0 NOT NULL | ✅ | 新行默认 0，配合 `INSERT ... ON CONFLICT ... SET count = count + 1` 原子递增 |
| 外键 `user_id → users(id)` ON DELETE cascade | ✅ | 用户删除时计数行自动清理，无孤儿数据 |
| 无额外列 | ✅ | 结构简洁，无冗余字段 |

### 1.2 创建索引 `idx_share_create_usage_day`

```sql
CREATE INDEX `idx_share_create_usage_day` ON `share_create_usage` (`day`);
```

| 检查项 | 结果 | 说明 |
|--------|------|------|
| 索引列 `day` | ✅ | 支持按日期聚合/清理过期计数行的查询 |
| 主键已覆盖 `(user_id, day)` | ✅ | 按用户+日期查询走主键，无需额外单列索引 |

### 1.3 给 `users` 表增加 `share_create_limit` 列

```sql
ALTER TABLE `users` ADD `share_create_limit` integer;
```

| 检查项 | 结果 | 说明 |
|--------|------|------|
| 列名 `share_create_limit` | ✅ | 与测试 C-10、C-9 的断言一致 |
| 类型 `integer`，可为 NULL | ✅ | NULL = 不限（存量账号默认 NULL，行为零变化） |
| 无 DEFAULT 值 | ✅ | 现有行自动为 NULL，无需回填，无数据迁移风险 |

---

## 二、并发写入风险审查

迁移文件本身不涉及并发写入，但为配套应用代码 `lib/share-limits.ts` 的 `reserveShareCreate` 提供基础：

| 风险点 | 应用层处理 | 评级 |
|--------|-----------|------|
| 读-改-写窗口（先查计数后写） | 使用 `INSERT ... ON CONFLICT DO UPDATE ... WHERE guard RETURNING` 原子语句 | ✅ 低 |
| 并发两个请求同时越过上限 | D1/SQLite 写语句串行化，守卫 `count + 1 <= lim` 在写锁下求值，只有第一个放行 | ✅ 低 |
| 被拒请求误扣名额 | 守卫不满足时 DO UPDATE 被跳过，RETURNING 返回空行，原计数不变 | ✅ 低 |
| 跨 UTC 零点日键错配 | `reserveShareCreate` 返回的 `day` 必须原样传给 `releaseShareCreate`，路由代码已通过 `reservedDay` 变量传递（C-11 静态护栏已验证） | ✅ 低 |
| 删除分享回收名额绕过上限 | 计数落在独立表 `share_create_usage`，与 `shares` 表解耦；删除/过期都不回收 | ✅ 低 |
| 复用已有分享不消耗名额 | `existing` 分支直接复用，不调用 `reserveShareCreate` | ✅ 低 |

---

## 三、重复执行风险（幂等性）

这是本次审查发现的**唯一需要注意的风险**：

| 语句 | 重复执行行为 | 风险 |
|------|-------------|------|
| `CREATE TABLE share_create_usage` | 无 `IF NOT EXISTS`，第二次执行报 "table already exists" | ⚠️ 中 |
| `CREATE INDEX idx_share_create_usage_day` | 无 `IF NOT EXISTS`，第二次执行报 "index already exists" | ⚠️ 中 |
| `ALTER TABLE users ADD share_create_limit` | 无 `IF NOT EXISTS`，第二次执行报 "duplicate column" | ⚠️ 中 |

**结论**：该迁移**不是幂等的**，重复执行会失败。这在 Drizzle 迁移体系中是正常的（迁移设计为一次性应用），但如果部署脚本缺乏「已应用」记录的校验，可能导致重复执行尝试。

**建议**：在部署前确认迁移记录表（`_journal` / `drizzle_meta`）中已标记 0017 为已应用，避免重复运行。

---

## 四、回滚方案审查

| 检查项 | 结果 | 说明 |
|--------|------|------|
| 对应回滚脚本 | ❌ **缺失** | `drizzle/rollback/` 下只有 `0014_drop_b2_monitoring.sql` 和 `0013_drop_default_node.sql`，无 `0017` 的回滚 |
| 手动回滚步骤 | 可推导 | 需手动：`DROP TABLE share_create_usage`、`DROP INDEX idx_share_create_usage_day`、`ALTER TABLE users DROP COLUMN share_create_limit` |

**建议**：补充 `drizzle/rollback/0017_drop_share_create_limit.sql`，内容如下：

```sql
ALTER TABLE `users` DROP COLUMN `share_create_limit`;--> statement-breakpoint
DROP INDEX `idx_share_create_usage_day`;--> statement-breakpoint
DROP TABLE `share_create_usage`;
```

---

## 五、旧数据兼容性审查

| 检查项 | 结果 | 说明 |
|--------|------|------|
| 现有 `users` 行 | ✅ | `share_create_limit` 新增为 NULL，`readShareCreateLimit` 返回 null → 不限，行为零变化 |
| 现有 `shares` 行 | ✅ | 无列变更，不受影响 |
| 现有 `share_create_usage` | ✅ | 全新表，无历史数据 |
| 测试 C-1 行为零变化 | ✅ | `share_create_limit = NULL` 时创建分享不写 `share_create_usage` 任何行 |

---

## 六、与测试用例的一致性

测试文件 `test/phase10-share-create-limit.test.ts` 的 C-10 断言：

| 断言 | 迁移是否满足 |
|------|-------------|
| 迁移必须包含 `share_create_limit` | ✅ `ALTER TABLE users ADD share_create_limit integer` |
| 迁移必须创建 `share_create_usage` 表 | ✅ `CREATE TABLE share_create_usage (...)` |

C-11 静态护栏（归还必须传 `reservedDay`）：应用代码 `app/api/shares/route.ts` 已全部通过 `reservedDay` 变量传递，与迁移无直接关系，但迁移提供了 `day` 列的基础。

---

## 七、审查结论与建议

### 安全评级：✅ 可应用（仅在获授权后）

### 建议事项

1. **补充回滚脚本**（建议）：在 `drizzle/rollback/` 新增 `0017_drop_share_create_limit.sql`，便于故障回滚。
2. **部署前校验迁移记录**（必须）：确认 `_journal` / `drizzle_meta` 中 0017 尚未标记为已应用，避免重复执行导致的 "table already exists" / "duplicate column" 错误。
3. **不修改迁移内容**：当前 SQL 已满足所有测试断言，无需改动。若加 `IF NOT EXISTS` 会改变 Drizzle 迁移语义，不建议。
4. **生产应用前需用户明确授权**：涉及生产 schema 变更（新表 + 新列），按安全边界不得自行执行。

---

## 八、免责声明

本报告基于源代码静态审查，**未在真实数据库上执行迁移**，未验证生产环境的实际执行结果。所有结论仅适用于隔离分支 `feature/phase9-1-quota-bypass-fix`，`main` 分支 (`ba7ec71`) 未受任何影响。
