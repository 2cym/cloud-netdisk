import { getDb, type Env } from "@/lib/db";
import { auditLogs } from "@/drizzle/schema";

/** 操作者标识：id 与邮箱任一即可，邮箱用于用户被删后的可追溯性 */
export type AuditActor = {
  id?: string | null;
  email?: string | null;
};

/** 已定义的审计动作，便于筛选器与类型安全 */
export const AUDIT_ACTIONS = {
  userBan: "user.ban",
  userUnban: "user.unban",
  userPromote: "user.promote",
  userDemote: "user.demote",
  userQuotaUpdate: "user.quota.update",
  userDownloadQuotaUpdate: "user.download_quota.update",
  userShareLimitUpdate: "user.share_limit.update",
  userPermissionsUpdate: "user.permissions.update",
  fileDelete: "file.delete",
  fileRename: "file.rename",
  fileMove: "file.move",
  fileRenameMove: "file.rename_move",
  fileBatchDelete: "file.batch_delete",
  fileBatchMove: "file.batch_move",
  trashEmpty: "trash.empty",
  shareCreate: "share.create",
  shareDelete: "share.delete",
  nodeCreate: "node.create",
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/** 中文展示名，供后台 UI 使用 */
export const AUDIT_ACTION_LABELS: Record<string, string> = {
  [AUDIT_ACTIONS.userBan]: "封禁用户",
  [AUDIT_ACTIONS.userUnban]: "解封用户",
  [AUDIT_ACTIONS.userPromote]: "设为管理员",
  [AUDIT_ACTIONS.userDemote]: "取消管理员",
  [AUDIT_ACTIONS.userQuotaUpdate]: "调整配额",
  [AUDIT_ACTIONS.userDownloadQuotaUpdate]: "调整下载配额",
  [AUDIT_ACTIONS.userShareLimitUpdate]: "调整分享创建上限",
  [AUDIT_ACTIONS.userPermissionsUpdate]: "修改权限",
  [AUDIT_ACTIONS.fileDelete]: "删除文件",
  [AUDIT_ACTIONS.fileRename]: "重命名文件",
  [AUDIT_ACTIONS.fileMove]: "移动文件",
  [AUDIT_ACTIONS.fileRenameMove]: "重命名并移动文件",
  [AUDIT_ACTIONS.fileBatchDelete]: "批量删除文件",
  [AUDIT_ACTIONS.fileBatchMove]: "批量移动文件",
  [AUDIT_ACTIONS.trashEmpty]: "清空回收站",
  [AUDIT_ACTIONS.shareCreate]: "创建分享",
  [AUDIT_ACTIONS.shareDelete]: "取消分享",
  [AUDIT_ACTIONS.nodeCreate]: "新建存储节点",
};

function stringifyDetails(details: unknown): string | null {
  if (details === undefined || details === null) return null;
  if (typeof details === "string") return details;
  try {
    return JSON.stringify(details);
  } catch {
    return null;
  }
}

/**
 * 写入一条审计日志。
 *
 * 设计约束：审计失败绝不阻断主业务 —— 内部吞掉异常并打印，调用方无需 try/catch。
 */
export async function writeAuditLog(
  env: Env,
  user: AuditActor | null,
  action: string,
  targetId?: string | null,
  details?: unknown,
): Promise<void> {
  try {
    const db = getDb(env);
    await db.insert(auditLogs).values({
      userId: user?.id ?? null,
      userEmail: user?.email ?? null,
      action,
      targetId: targetId ?? null,
      details: stringifyDetails(details),
    });
  } catch (err) {
    console.error("[audit] 写入失败", { action, targetId }, err);
  }
}
