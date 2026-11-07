import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { shares } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";

export const runtime = "nodejs";

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_shares");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const row = await db
    .select({ id: shares.id })
    .from(shares)
    .where(eq(shares.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db.delete(shares).where(eq(shares.id, params.id));
  return NextResponse.json({ ok: true });
}