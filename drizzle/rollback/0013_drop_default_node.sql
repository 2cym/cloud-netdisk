-- 回滚脚本：撤销 0013 迁移（移除「默认节点」机制）
--
-- 用法（**仅在明确授权后**对生产执行）：
--   npx wrangler d1 execute netdisk-db --remote --file=drizzle/rollback/0013_drop_default_node.sql
--
-- 说明：
-- 1. 先删部分唯一索引，再删列——顺序反了会因索引依赖而失败。
-- 2. SQLite 的 ALTER TABLE ... DROP COLUMN 需要 SQLite >= 3.35，D1 满足该版本。
-- 3. 回滚后应用层必须同时回退到 ba7ec71 的代码（该版本不认识 is_default 列），
--    否则新建节点会因为插入未知列而失败。
-- 4. 本脚本不会删除任何文件对象，只回收「默认节点」这一列及其索引。

DROP INDEX IF EXISTS `storage_nodes_single_default`;
ALTER TABLE `storage_nodes` DROP COLUMN `is_default`;
