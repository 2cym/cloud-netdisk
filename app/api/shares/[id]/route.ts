import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { shares } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";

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
    .select({ id: shares.id })
    .from(shares)
    .where(and(eq(shares.id, params.id), eq(shares.userId, session.user.id)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  await db.delete(shares).where(eq(shares.id, params.id));
  return NextResponse.json({ ok: true });
}