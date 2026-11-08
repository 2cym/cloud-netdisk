import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { shares } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const row = await db
    .select({ id: shares.id, token: shares.token, fileId: shares.fileId })
    .from(shares)
    .where(and(eq(shares.id, params.id), eq(shares.userId, session.user.id)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  await db.delete(shares).where(eq(shares.id, params.id));

  await writeAuditLog(
    e,
    { id: session.user.id, email: session.user.email ?? null },
    AUDIT_ACTIONS.shareDelete,
    row.fileId,
    { token: row.token, shareId: row.id },
  );

  return NextResponse.json({ ok: true });
}