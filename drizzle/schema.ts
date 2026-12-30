import { sqliteTable, text, integer, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import type { AdapterAccountType } from "next-auth/adapters";

// Auth.js DrizzleAdapter 必需表
export const users = sqliteTable("users", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  name: text("name"),
  email: text("email").notNull().unique(),
  emailVerified: text("email_verified"),
  image: text("image"),
  passwordHash: text("password_hash"),
  // 角色：user / admin，默认 user
  role: text("role").notNull().default("user"),
  // 是否被封禁：true 则禁止登录
  isBanned: integer("is_banned", { mode: "boolean" }).notNull().default(false),
  // 存储配额（字节），默认 1GB；主管理员在代码层豁免，此值仅作展示
  quotaBytes: integer("quota_bytes").notNull().default(1073741824),
  // 每日下载流量配额（字节）：null = 不限（存量账号默认不设限，行为零变化）；
  // 主管理员在代码层豁免，见 lib/download-quota.ts
  downloadQuotaBytes: integer("download_quota_bytes"),
  // 每日可创建分享的上限（次数）：null = 不限（存量账号默认不设限，行为零变化）；
  // 0 = 禁止创建分享；主管理员在代码层豁免，见 lib/share-limits.ts
  shareCreateLimit: integer("share_create_limit"),
  // 细粒度权限（RBAC）：JSON 字符串数组，见 lib/permissions.ts；空数组 = 旧版管理员默认全权限
  permissions: text("permissions").notNull().default("[]"),
  // 开放 API 令牌（Bearer），形如 sk_xxx；首次调用 /api/open/login 时生成并长期复用
  apiToken: text("api_token").unique(),
});

export const accounts = sqliteTable("accounts", {
  id: text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  type: text("type").$type<AdapterAccountType>().notNull(),
  provider: text("provider").notNull(),
  providerAccountId: text("provider_account_id").notNull(),
  refresh_token: text("refresh_token"),
  access_token: text("access_token"),
  expires_at: text("expires_at"),
  token_type: text("token_type"),
  scope: text("scope"),
  id_token: text("id_token"),
  session_state: text("session_state"),
});

export const verificationTokens = sqliteTable("verification_tokens", {
  identifier: text("identifier").notNull(),
  token: text("token").notNull(),
  expires: text("expires").notNull(),
});

// 文件与文件夹
export const files = sqliteTable(
  "files",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    parentId: text("parent_id"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    isFolder: integer("is_folder", { mode: "boolean" }).notNull().default(false),
    size: integer("size").notNull().default(0),
    mime: text("mime"),
    r2Key: text("r2_key"),
    nodeId: text("node_id"),
    // 文件内容 SHA-256（小写十六进制），用于秒传去重；历史数据为 null
    hash: text("hash"),
    // WebDAV 写锁状态：由 webdav_locks 维护，便于快速判断
    isLocked: integer("is_locked", { mode: "boolean" }).notNull().default(false),
    // 前端 Canvas 生成的缩略图对象键（图片/视频）；无缩略图为 null
    thumbnailKey: text("thumbnail_key"),
    isDeleted: integer("is_deleted", { mode: "boolean" }).notNull().default(false),
    deletedAt: integer("deleted_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    userParentIdx: index("idx_files_user_parent").on(t.userId, t.parentId),
    hashIdx: index("idx_files_hash").on(t.hash),
  }),
);

// 文件分享
export const shares = sqliteTable(
  "shares",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    password: text("password"),
    expiresAt: integer("expires_at", { mode: "timestamp" }),
    // 分享被下载的次数
    downloadCount: integer("download_count").notNull().default(0),
    // 允许下载的最大次数；null = 不限（存量分享默认不限，行为零变化）
    maxDownloads: integer("max_downloads"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    userIdx: index("idx_shares_user").on(t.userId),
  }),
);

export type FileRow = typeof files.$inferSelect;
export type NewFileRow = typeof files.$inferInsert;
export type ShareRow = typeof shares.$inferSelect;

// 分片上传会话记录
export const uploadSessions = sqliteTable(
  "upload_sessions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    uploadId: text("upload_id").notNull(),
    nodeId: text("node_id"),
    status: text("status").notNull().default("uploading"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    userIdx: index("idx_upload_sessions_user").on(t.userId),
  }),
);

export type UploadSessionRow = typeof uploadSessions.$inferSelect;

// 存储节点
export const storageNodes = sqliteTable(
  "storage_nodes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    endpoint: text("endpoint").notNull(),
    region: text("region").notNull().default("us-west-004"),
    accessKey: text("access_key").notNull(),
    secretKey: text("secret_key").notNull(),
    bucketName: text("bucket_name").notNull(),
    isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
    // 默认节点：新建文件优先落到它。数据库层用「部分唯一索引」保证至多一个，
    // 避免并发切换时出现两个默认节点（应用层判断不足以承担这个约束）。
    isDefault: integer("is_default", { mode: "boolean" }).notNull().default(false),
  },
  (t) => ({
    activeIdx: index("idx_storage_nodes_active").on(t.isActive),
    // WHERE is_default = 1 的部分唯一索引：只有「默认行」参与唯一性约束，
    // 非默认行可以有任意多条。SQLite / D1 均支持部分索引。
    singleDefaultIdx: uniqueIndex("storage_nodes_single_default")
      .on(t.isDefault)
      .where(sql`${t.isDefault} = 1`),
  }),
);

export type StorageNodeRow = typeof storageNodes.$inferSelect;
export type NewStorageNodeRow = typeof storageNodes.$inferInsert;

// 审计日志：记录敏感的后台与文件操作，仅主管理员可查看。
// userId 故意不加外键：用户被删除后日志仍需保留可追溯性。
export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // 操作者 id / 邮箱快照
    userId: text("user_id"),
    userEmail: text("user_email"),
    // 动作标识，如 user.ban / user.permissions.update / file.delete / trash.empty / share.create / share.delete
    action: text("action").notNull(),
    // 目标对象 id（用户 / 文件 / 分享）
    targetId: text("target_id"),
    // 附加信息（JSON 字符串），如改动前后的权限、被封禁者邮箱
    details: text("details"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    actionIdx: index("idx_audit_logs_action").on(t.action),
    createdIdx: index("idx_audit_logs_created").on(t.createdAt),
  }),
);

// WebDAV 写锁：Office 打开文档编辑时申请，过期后由请求钩子清理
export const webdavLocks = sqliteTable(
  "webdav_locks",
  {
    // 完整 lock token，形如 opaquellocktoken:<uuid>
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (t) => ({
    fileIdx: index("idx_webdav_locks_file").on(t.fileId),
    expiryIdx: index("idx_webdav_locks_expiry").on(t.expiresAt),
  }),
);

export type WebdavLockRow = typeof webdavLocks.$inferSelect;

export type AuditLogRow = typeof auditLogs.$inferSelect;
export type NewAuditLogRow = typeof auditLogs.$inferInsert;

// ---------------------------------------------------------------------------
// B2 Class B 事务监控
//
// 三张表，对应三种**来源分级**，彼此不可混用：
//   1. b2_usage_hourly —— 应用自身请求计数（Worker 侧观测值）
//   2. b2_official_counters —— 官方账户计量（B2 控制台人工录入）
//   3. b2_alert_events / b2_alert_state —— 告警记录与去重状态
// ---------------------------------------------------------------------------

/**
 * 应用侧每小时计数（UTC）。
 *
 * 注意：这些数字是**观测值**，不是 B2 账单计数。
 * 直传下载由浏览器直接向 B2 取数据，Worker 只能观测到
 * 「签发了一张预签名 URL」，因此 direct_redirects 是**估算**的前置量。
 */
export const b2UsageHourly = sqliteTable(
  "b2_usage_hourly",
  {
    /** UTC 日期，形如 2026-12-25 */
    day: text("day").notNull(),
    /** UTC 小时 0..23 */
    hour: integer("hour").notNull(),
    /** Worker 发起并完成的下载（中转） */
    proxiedDownloads: integer("proxied_downloads").notNull().default(0),
    /** Worker 签发的直传预签名 URL 数（浏览器侧 GET 属估算） */
    directRedirects: integer("direct_redirects").notNull().default(0),
    /** 对象上传（含分片单块） */
    uploads: integer("uploads").notNull().default(0),
    /** 对象删除 */
    deletes: integer("deletes").notNull().default(0),
    /** 服务端复制 */
    copies: integer("copies").notNull().default(0),
    /** 分片管理操作（init / complete / abort） */
    multipartOps: integer("multipart_ops").notNull().default(0),
    /** 中转传输字节（观测） */
    bytesProxied: integer("bytes_proxied").notNull().default(0),
    /** 直传字节（估算，来自文件大小） */
    bytesDirectEstimated: integer("bytes_direct_estimated").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.day, t.hour] }),
    dayIdx: index("idx_b2_usage_hourly_day").on(t.day),
  }),
);

export type B2UsageHourlyRow = typeof b2UsageHourly.$inferSelect;

/**
 * 官方账户计量读数（人工从 B2 控制台录入）。
 *
 * B2 **没有**公开的用量查询 API：控制台「每天 B 班交易」是唯一权威来源，
 * 且刷新存在滞后（实测约 7 分钟）。因此这里存的是人工读数快照。
 */
export const b2OfficialCounters = sqliteTable("b2_official_counters", {
  /** UTC 日期 */
  day: text("day").primaryKey(),
  /** 官方「每天 B 班交易」计数 */
  classB: integer("class_b").notNull(),
  /** 官方「每天下载带宽」计数（字节），可空 */
  bytesDownloaded: integer("bytes_downloaded"),
  /** 读数来源说明，如 b2-console */
  source: text("source"),
  /** 录入人 */
  recordedBy: text("recorded_by"),
  /** 录入时间（毫秒） */
  recordedAt: integer("recorded_at").notNull(),
});

export type B2OfficialCounterRow = typeof b2OfficialCounters.$inferSelect;

/** 告警事件（去重后落库的每一次通知）。 */
export const b2AlertEvents = sqliteTable(
  "b2_alert_events",
  {
    id: text("id").primaryKey(),
    /** UTC 日期 */
    day: text("day").notNull(),
    /** threshold | anomaly */
    kind: text("kind").notNull(),
    /** normal | near | high | exhausted */
    level: text("level").notNull(),
    /** 通知原因：first_observation / escalation / cooldown_elapsed / recovery */
    reason: text("reason").notNull(),
    message: text("message").notNull(),
    /** 触发时的关键数值（JSON） */
    snapshot: text("snapshot"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    dayIdx: index("idx_b2_alert_events_day").on(t.day),
    createdIdx: index("idx_b2_alert_events_created").on(t.createdAt),
  }),
);

export type B2AlertEventRow = typeof b2AlertEvents.$inferSelect;

/** 告警去重状态：每个「日期 + 类别」一条。 */
export const b2AlertState = sqliteTable("b2_alert_state", {
  /** 告警键（threshold / anomaly） */
  key: text("key").primaryKey(),
  /** 最近一次判定的级别 */
  level: text("level").notNull(),
  /** 最近一次**实际通知**的时间（毫秒） */
  lastNotifiedAt: integer("last_notified_at").notNull(),
  /** 累计通知次数 */
  notifyCount: integer("notify_count").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export type B2AlertStateRow = typeof b2AlertState.$inferSelect;

/**
 * 每用户每日下载流量用量（UTC 日）。
 *
 * 用途：给每个用户一个「每日可下载字节数」的上限，直接压住 B2 的
 * Class B / 下载带宽配额（B2 的日配额在 00:00 GMT 重置，与本表的
 * UTC 日口径对齐，两个数字可以直接对照）。
 *
 * 计量口径与 B2 一致：**按实际请求的字节数计**，重复下载同一段会重复计入
 * （B2 侧同样会重复消耗额度）。断点续传的分段各段不重叠，因此分段下载
 * 的总计入量等于文件大小，不会重复计费。
 *
 * 注意：直传（302 预签名）路径由浏览器直接向 B2 取数，应用看不到真实字节，
 * 只能按文件大小**估算**该次请求的字节；中转路径按响应实际长度计入。
 */
export const downloadQuotaUsage = sqliteTable(
  "download_quota_usage",
  {
    /** 所属用户 */
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** UTC 日期，形如 2026-12-26（与 B2 配额重置时刻对齐） */
    day: text("day").notNull(),
    /** 当日已计入的下载字节数 */
    bytes: integer("bytes").notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.day] }),
    dayIdx: index("idx_download_quota_usage_day").on(t.day),
  }),
);

export type DownloadQuotaUsageRow = typeof downloadQuotaUsage.$inferSelect;

/**
 * 每用户每日「创建分享」次数（UTC 日）。
 *
 * 与 `shares` 表**独立**：删除分享、分享过期都**不会**回收已计次数。
 * 这一点是硬要求——若直接对 `shares` 做「滚动窗口内 COUNT(*)」，
 * 用户可「创建 → 删除 → 创建」无限腾出名额（删除是硬删，行真的没了），
 * 上限形同虚设。计数单独落表后，删除/过期都不影响已用次数。
 *
 * 口径（见 lib/share-limits.ts）：
 * - 新建分享（插入了新行）→ 计 1；
 * - 复用已有分享（同文件改限制）→ 不计；
 * - 窗口被拒的请求 → 不写库（预扣被守卫挡下）。
 */
export const shareCreateUsage = sqliteTable(
  "share_create_usage",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** UTC 日期，形如 2026-12-27（与下载配额同一 UTC 日口径） */
    day: text("day").notNull(),
    /** 当日已创建的分享数 */
    count: integer("count").notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.day] }),
    dayIdx: index("idx_share_create_usage_day").on(t.day),
  }),
);

export type ShareCreateUsageRow = typeof shareCreateUsage.$inferSelect;
