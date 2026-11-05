import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { storageNodes } from "@/drizzle/schema";
import { requireAdmin } from "@/lib/admin";

export const runtime = "nodejs";

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { db } = await requireAdmin();
  const body = (await req.json().catch(() => null)) as {
    isActive?: boolean;
  } | null;
  if (typeof body?.isActive !== "boolean") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  const row = await db
    .select({ id: storageNodes.id })
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db
    .update(storageNodes)
    .set({ isActive: body.isActive })
    .where(eq(storageNodes.id, params.id))
    .run();

  return NextResponse.json({ ok: true, isActive: body.isActive });
}

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { db } = await requireAdmin();

  const row = await db
    .select({ id: storageNodes.id })
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db.delete(storageNodes).where(eq(storageNodes.id, params.id));
  return NextResponse.json({ ok: true });
}