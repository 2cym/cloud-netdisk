export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { createStorage } from "@/lib/storage";


async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return { e, userId: session?.user?.id ?? null };
}

// 递归收集子树下的文件 id 与 r2Key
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

export async function DELETE(req: Request) {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id_required" }, { status: 400 });

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.userId, userId)))
    .get();
  if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { ids, r2Keys } = row.isFolder
    ? await collectSubtree(db, userId, id)
    : { ids: [id], r2Keys: row.r2Key ? [row.r2Key] : [] };

  // D1 原子性：所有 DELETE 走 batch()
  const statements = ids.map((fid) => db.delete(files).where(eq(files.id, fid)));
  if (statements.length) await db.batch(statements as never);

  // R2 删除为幂等操作，失败不回滚 D1
  if (r2Keys.length) {
    const storage = createStorage(e);
    await Promise.allSettled(r2Keys.map((k) => storage.remove(k)));
  }

  return NextResponse.json({ ok: true, deleted: ids.length });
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
