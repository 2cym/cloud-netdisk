import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { users } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import {
  PERMISSIONS,
  serializePermissionAssignment,
  type Permission,
} from "@/lib/permissions";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

type Action =
  | "ban"
  | "unban"
  | "promote"
  | "demote"
  | "set_quota"
  | "set_download_quota"
  | "set_share_limit";

const ACTIONS: readonly Action[] = [
  "ban",
  "unban",
  "promote",
  "demote",
  "set_quota",
  "set_download_quota",
  "set_share_limit",
];

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_users_write");
  if (!authz.ok) return authz.response;
  const { db, userId, e, email } = authz.ctx;
  const actor = { id: userId, email };

  const body = (await req.json().catch(() => null)) as {
    action?: Action;
    quotaBytes?: number;
    /** 每日下载流量配额（字节）：null = 不限 */
    downloadQuotaBytes?: number | null;
    /** 每日创建分享上限（次/UTC 日）：null = 不限，0 = 禁止创建 */
    shareCreateLimit?: number | null;
    /** 提升为管理员时可同时指定权限；省略则按「显式无权限」处理。 */
    permissions?: string[];
  } | null;
  const action = body?.action;
  if (!action || !ACTIONS.includes(action)) {
    return NextResponse.json({ error: "invalid_action" }, { status: 400 });
  }

  // 目标用户必须存在
  const target = await db
    .select({ id: users.id, email: users.email, role: users.role })
    .from(users)
    .where(eq(users.id, params.id))
    .get();
  if (!target) {
    return NextResponse.json({ error: "user_not_found" }, { status: 404 });
  }

  // 主管理员防暴政：封禁 / 降级 / 调整配额一律拦截（邮箱为准，不依赖 role 字段是否被误改）
  if (
    isMainAdmin(target.email) &&
    (action === "ban" ||
      action === "demote" ||
      action === "set_quota" ||
      action === "set_download_quota" ||
      action === "set_share_limit")
  ) {
    return NextResponse.json(
      { error: "main_admin_protected" },
      { status: 403 },
    );
  }

  // 不能封禁/降级自己，避免把自己锁在后台外
  if (target.id === userId && (action === "ban" || action === "demote")) {
    return NextResponse.json(
      { error: action === "ban" ? "cannot_ban_self" : "cannot_demote_self" },
      { status: 400 },
    );
  }

  if (action === "set_quota") {
    const quotaBytes = Math.floor(Number(body?.quotaBytes));
    if (!Number.isFinite(quotaBytes) || quotaBytes < 0) {
      return NextResponse.json({ error: "invalid_quota" }, { status: 400 });
    }
    await db
      .update(users)
      .set({ quotaBytes })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(e, actor, AUDIT_ACTIONS.userQuotaUpdate, params.id, {
      targetEmail: target.email,
      quotaBytes,
    });
    return NextResponse.json({ ok: true, quotaBytes });
  }

  if (action === "set_download_quota") {
    // null = 不限（清空限额）；数字 = 每日可下载字节数
    const raw = body?.downloadQuotaBytes;
    const downloadQuotaBytes =
      raw === null || raw === undefined
        ? null
        : Math.floor(Number(raw));
    if (
      downloadQuotaBytes !== null &&
      (!Number.isFinite(downloadQuotaBytes) || downloadQuotaBytes < 0)
    ) {
      return NextResponse.json({ error: "invalid_download_quota" }, { status: 400 });
    }
    await db
      .update(users)
      .set({ downloadQuotaBytes })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(
      e,
      actor,
      AUDIT_ACTIONS.userDownloadQuotaUpdate,
      params.id,
      { targetEmail: target.email, downloadQuotaBytes },
    );
    return NextResponse.json({ ok: true, downloadQuotaBytes });
  }

  if (action === "set_share_limit") {
    // null = 不限（清空上限）；非负整数 = 每日（UTC）最多创建多少个分享；0 = 禁止创建
    const rawLimit = body?.shareCreateLimit;
    const shareCreateLimit =
      rawLimit === null || rawLimit === undefined ? null : Math.floor(Number(rawLimit));
    if (
      shareCreateLimit !== null &&
      (!Number.isFinite(shareCreateLimit) || shareCreateLimit < 0)
    ) {
      return NextResponse.json(
        { error: "invalid_share_limit" },
        { status: 400 },
      );
    }
    await db
      .update(users)
      .set({ shareCreateLimit })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(
      e,
      actor,
      AUDIT_ACTIONS.userShareLimitUpdate,
      params.id,
      { targetEmail: target.email, shareCreateLimit },
    );
    return NextResponse.json({ ok: true, shareCreateLimit });
  }

  if (action === "ban" || action === "unban") {
    const isBanned = action === "ban";
    await db
      .update(users)
      .set({ isBanned })
      .where(eq(users.id, params.id))
      .run();
    await writeAuditLog(
      e,
      actor,
      isBanned ? AUDIT_ACTIONS.userBan : AUDIT_ACTIONS.userUnban,
      params.id,
      { targetEmail: target.email },
    );
    return NextResponse.json({ ok: true, isBanned });
  }

  const role = action === "promote" ? "admin" : "user";

  if (action === "promote") {
    // 提升时**必须显式落定权限**。
    // 旧实现只改 role 不改 permissions，被提升者保留注册时的默认值 '[]'，
    // 而 '[]' 在旧语义下等于「全部权限」——于是「提升为管理员」实际等于
    // 「授予超级管理员」。修复记录：第四阶段安全审计 S-2。
    // 现在：请求带了 permissions 就按它落定；没带就落成「显式无权限」，
    // 由主管理员随后在界面上分配（响应里的 permissionsConfigured=false 即为提示）。
    const requested = Array.isArray(body?.permissions) ? body.permissions : null;
    const granted: Permission[] = requested
      ? requested.filter((p): p is Permission =>
          (PERMISSIONS as readonly string[]).includes(p),
        )
      : [];

    await db
      .update(users)
      .set({ role, permissions: serializePermissionAssignment(granted) })
      .where(eq(users.id, params.id))
      .run();

    await writeAuditLog(
      e,
      actor,
      AUDIT_ACTIONS.userPromote,
      params.id,
      {
        targetEmail: target.email,
        role,
        permissions: granted,
        permissionsConfigured: requested !== null,
      },
    );
    return NextResponse.json({
      ok: true,
      role,
      permissions: granted,
      // false = 尚未分配权限，该账号当前没有任何管理权限
      permissionsConfigured: requested !== null,
    });
  }

  await db.update(users).set({ role }).where(eq(users.id, params.id)).run();
  await writeAuditLog(
    e,
    actor,
    AUDIT_ACTIONS.userDemote,
    params.id,
    { targetEmail: target.email, role },
  );
  return NextResponse.json({ ok: true, role });
}
