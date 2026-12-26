import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { files, shares, users } from "@/drizzle/schema";
import { requireAdmin } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import { remainingDownloads, shareStatus } from "@/lib/share-limits";

export const runtime = "nodejs";

/**
 * 全站分享管理：仅主管理员（cymcmx@outlook.com）可用。
 * 不走 RBAC 权限数组，直接硬校验邮箱。
 */
async function requireMainAdmin() {
  const authz = await requireAdmin();
  if (!authz.ok) return authz;
  if (!isMainAdmin(authz.ctx.email)) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "super_admin_only" }, { status: 403 }),
    };
  }
  return authz;
}

export async function GET() {
  const authz = await requireMainAdmin();
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const rows = await db
    .select({
      id: shares.id,
      token: shares.token,
      hasPassword: shares.password,
      expiresAt: shares.expiresAt,
      createdAt: shares.createdAt,
      downloadCount: shares.downloadCount,
      maxDownloads: shares.maxDownloads,
      fileName: files.name,
      fileSize: files.size,
      ownerEmail: users.email,
    })
    .from(shares)
    .innerJoin(files, eq(shares.fileId, files.id))
    .innerJoin(users, eq(shares.userId, users.id))
    .orderBy(desc(shares.createdAt))
    .all();

  return NextResponse.json({
    shares: rows.map((r) => ({
      id: r.id,
      token: r.token,
      hasPassword: r.hasPassword != null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      createdAt: r.createdAt?.toISOString() ?? null,
      downloadCount: r.downloadCount ?? 0,
      maxDownloads: r.maxDownloads ?? null,
      remainingDownloads: remainingDownloads(r),
      status: shareStatus(r),
      fileName: r.fileName,
      fileSize: r.fileSize,
      ownerEmail: r.ownerEmail,
    })),
  });
}