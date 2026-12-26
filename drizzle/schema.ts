import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";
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
