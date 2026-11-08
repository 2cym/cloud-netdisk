import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { shares } from "@/drizzle/schema";
import { requireAdmin } from "@/lib/authz";
import { isMainAdmin } from "@/lib/roles";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  // 全站分享管理：仅主管理员
  const authz = await requireAdmin();
  if (!authz.ok) return authz.response;
  if (!isMainAdmin(authz.ctx.email)) {
    return NextResponse.json({ error: "super_admin_only" }, { status: 403 });
  }
  const { db, e, userId, email } = authz.ctx;

  const row = await db
    .select({ id: shares.id, token: shares.token, fileId: shares.fileId, userId: shares.userId })
    .from(shares)
    .where(eq(shares.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db.delete(shares).where(eq(shares.id, params.id));

  await writeAuditLog(e, { id: userId, email }, AUDIT_ACTIONS.shareDelete, row.fileId, {
    token: row.token,
    shareId: row.id,
    ownerId: row.userId,
    byAdmin: true,
  });

  return NextResponse.json({ ok: true });
}