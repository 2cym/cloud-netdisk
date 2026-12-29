-- 回滚脚本：撤销 0017 迁移（移除「用户级每日分享创建上限」）
--
-- 用法（**仅在明确授权后**对生产执行）：
--   npx wrangler d1 execute netdisk-db --remote --file=drizzle/rollback/0017_drop_share_create_limit.sql
--
-- ⚠️ 本脚本**只能执行一次**。
--    原因：SQLite 不支持 `ALTER TABLE ... DROP COLUMN IF EXISTS`
--    （实测：near "EXISTS": syntax error），因此删列这一步在列已不存在时会报
--    `no such column: "share_create_limit"`。
--    `DROP TABLE IF EXISTS` 是幂等的，但删列不是。
--    与既有 0013 / 0014 回滚脚本的行为一致（它们同样只能执行一次）。
--    若误执行了两次，只需忽略第二次的错误：此时结构已经处于回滚后的正确状态，
--    不会有任何额外影响（第二次只可能失败在删列那一句）。
--
-- 说明：
-- 1. 先删 `share_create_usage` 表（它外键引用 users.id），再删 `users` 上的新列——
--    顺序反了会因外键依赖而失败。
-- 2. SQLite 的 ALTER TABLE ... DROP COLUMN 需要 SQLite >= 3.35，D1 满足该版本。
-- 3. **本脚本会删除分享创建计数历史**（share_create_usage 表整表消失）。
--    如需保留，请先导出该表再回滚。
-- 4. 回滚后应用层必须同时回退到不含 Phase 10-B 代码的版本：
--    `lib/share-limits.ts` 的 reserveShareCreate / releaseShareCreate 会去写
--    `share_create_usage` 表，users.shareCreateLimit 列也不再存在；
--    不回退代码会导致「创建分享」直接报「no such table」。
-- 5. 本脚本不会删除任何文件对象、分享记录（shares 表）或 B2 对象，
--    只回收「每日创建上限」这一机制及其计数表。

DROP TABLE IF EXISTS `share_create_usage`;
ALTER TABLE `users` DROP COLUMN `share_create_limit`;
