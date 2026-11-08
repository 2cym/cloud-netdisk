export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { collectSubtree } from "@/lib/file-tree";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";


async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return {
    e,
    userId: session?.user?.id ?? null,
    email: session?.user?.email ?? null,
  };
}

export async function DELETE(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const id = params.id;
  if (!id) return NextResponse.json({ error: "id_required" }, { status: 400 });

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.userId, userId)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // 软删除：自身 + 子树统一标记，保留 B2 实体便于恢复
  const { ids } = row.isFolder
    ? await collectSubtree(db, userId, id)
    : { ids: [id] };

  const now = new Date();
  const statements = ids.map((fid) =>
    db
      .update(files)
      .set({ isDeleted: true, deletedAt: now, updatedAt: now })
      .where(and(eq(files.id, fid), eq(files.userId, userId))),
  );
  if (statements.length) await db.batch(statements as never);

  await writeAuditLog(
    e,
    { id: userId, email },
    AUDIT_ACTIONS.fileDelete,
    id,
    { name: row.name, isFolder: row.isFolder, cascaded: ids.length },
  );

  return NextResponse.json({ ok: true, trashed: ids.length });
}

export async function PATCH(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId } = await resolveUser();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as { name?: string } | null;
  const name = String(body?.name ?? "").trim();
  if (!name) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db
    .update(files)
    .set({ name, updatedAt: new Date() })
    .where(and(eq(files.id, params.id), eq(files.userId, userId)));

  return NextResponse.json({ ok: true });
}
