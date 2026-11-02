import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { createStorage } from "@/lib/storage";

export const runtime = "nodejs";

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return { e, userId: session?.user?.id ?? null };
}

export async function GET() {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const rows = await db
    .select()
    .from(files)
    .where(and(eq(files.userId, userId), eq(files.isDeleted, true)))
    .orderBy(desc(files.deletedAt))
    .all();

  return NextResponse.json({
    files: rows.map((r) => ({
      ...r,
      createdAt: r.createdAt?.toISOString() ?? r.createdAt,
      updatedAt: r.updatedAt?.toISOString() ?? r.updatedAt,
      deletedAt: r.deletedAt?.toISOString() ?? r.deletedAt,
    })),
  });
}

// 清空回收站：D1 批量删除 + B2 物理删除
export async function DELETE() {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const rows = await db
    .select()
    .from(files)
    .where(and(eq(files.userId, userId), eq(files.isDeleted, true)))
    .all();

  if (rows.length === 0) {
    return NextResponse.json({ ok: true, purged: 0 });
  }

  const ids = rows.map((r) => r.id);
  const keys = rows.map((r) => r.r2Key).filter((k): k is string => Boolean(k));

  const statements = [];
  for (let i = 0; i < ids.length; i += 50) {
    const slice = ids.slice(i, i + 50);
    statements.push(
      db
        .delete(files)
        .where(and(eq(files.userId, userId), inArray(files.id, slice))),
    );
  }
  await db.batch(statements as never);

  if (keys.length) {
    const storage = createStorage(e);
    await Promise.allSettled(keys.map((k) => storage.remove(k)));
  }

  return NextResponse.json({ ok: true, purged: ids.length });
}