import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, inArray } from "drizzle-orm";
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

async function collectSubtree(
  db: ReturnType<typeof getDb>,
  userId: string,
  rootId: string,
) {
  const r2Keys: string[] = [];
  const ids: string[] = [rootId];
  const queue: string[] = [rootId];
  while (queue.length) {
    const batch = queue.splice(0, 50);
    const rows = await db
      .select()
      .from(files)
      .where(and(eq(files.userId, userId), inArray(files.parentId, batch)))
      .all();
    for (const r of rows) {
      ids.push(r.id);
      if (r.isFolder) queue.push(r.id);
      else if (r.r2Key) r2Keys.push(r.r2Key);
    }
  }
  return { ids, r2Keys };
}

// 恢复单个文件/文件夹到原目录（同时恢复仍处于删除状态的祖先目录）
export async function POST(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const now = new Date();
  const statements = [
    db
      .update(files)
      .set({ isDeleted: false, deletedAt: null, updatedAt: now })
      .where(and(eq(files.id, row.id), eq(files.userId, userId))),
  ];

  // 逐级向上恢复被软删除的祖先
  let parentId = row.parentId;
  while (parentId) {
    const parent = await db
      .select()
      .from(files)
      .where(and(eq(files.id, parentId), eq(files.userId, userId)))
      .get();
    if (!parent) break;
    if (parent.isDeleted) {
      statements.push(
        db
          .update(files)
          .set({ isDeleted: false, deletedAt: null, updatedAt: now })
          .where(and(eq(files.id, parent.id), eq(files.userId, userId))),
      );
      parentId = parent.parentId;
    } else {
      break;
    }
  }

  await db.batch(statements as never);
  return NextResponse.json({ ok: true });
}

// 彻底删除单个文件/文件夹（D1 + B2）
export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { ids, r2Keys } = row.isFolder
    ? await collectSubtree(db, userId, row.id)
    : { ids: [row.id], r2Keys: row.r2Key ? [row.r2Key] : [] };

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

  if (r2Keys.length) {
    const storage = createStorage(e);
    await Promise.allSettled(r2Keys.map((k) => storage.remove(k)));
  }

  return NextResponse.json({ ok: true, deleted: ids.length });
}