import { sqliteTable, text, integer, index } from "drizzle-orm/sqlite-core";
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
  },
  (t) => ({
    activeIdx: index("idx_storage_nodes_active").on(t.isActive),
  }),
);

export type StorageNodeRow = typeof storageNodes.$inferSelect;
export type NewStorageNodeRow = typeof storageNodes.$inferInsert;
