-- 回滚脚本：撤销 0014 迁移（移除 B2 Class B 监控相关表）
--
-- 用法（**仅在明确授权后**对生产执行）：
--   npx wrangler d1 execute netdisk-db --remote --file=drizzle/rollback/0014_drop_b2_monitoring.sql
--
-- 说明：
-- 1. 只删监控表，不触碰任何业务表（files / storage_nodes / users 等）与 B2 对象。
-- 2. 删除后应用侧仍可运行：lib/b2-usage.ts 的读写会失败并被 try/catch 吞掉，
--    但**必须同时**回退到不含监控代码的版本，否则监控 API 会持续报错。
-- 3. 告警历史（b2_alert_events）随表一并删除；如需保留请先导出。

DROP TABLE IF EXISTS `b2_alert_events`;
DROP TABLE IF EXISTS `b2_alert_state`;
DROP TABLE IF EXISTS `b2_official_counters`;
DROP TABLE IF EXISTS `b2_usage_hourly`;
