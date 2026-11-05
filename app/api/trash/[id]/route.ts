import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { collectSubtree } from "@/lib/file-tree";

export const runtime = "nodejs";

/** D1 单条语句绑定参数上限 100，按 50 分批切片 */
const CHUNK = 50;

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return { e, userId: session?.user?.id ?? null };
}

/**
 * 恢复：整棵子树一起恢复，并逐级向上恢复仍处于删除状态的祖先目录。
 * 只恢复根节点会导致文件夹"回来但里面是空的"。
 */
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

  const { ids } = row.isFolder
    ? await collectSubtree(db, userId, row.id)
    : { ids: [row.id] };

  // 逐级向上恢复被软删除的祖先
  const ancestors: string[] = [];
  let parentId = row.parentId;
  while (parentId) {
    const parent = await db
      .select()
      .from(files)
      .where(and(eq(files.id, parentId), eq(files.userId, userId)))
      .get();
    if (!parent) break;
    if (!parent.isDeleted) break;
    ancestors.push(parent.id);
    parentId = parent.parentId;
  }

  const all = [...ids, ...ancestors];
  const now = new Date();
  const statements = [];
  for (let i = 0; i < all.length; i += CHUNK) {
    const slice = all.slice(i, i + CHUNK);
    statements.push(
      db
        .update(files)
        .set({ isDeleted: false, deletedAt: null, updatedAt: now })
        .where(and(eq(files.userId, userId), inArray(files.id, slice))),
    );
  }
  await db.batch(statements as never);

  return NextResponse.json({ ok: true, restored: all.length });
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

  const { ids, objects } = row.isFolder
    ? await collectSubtree(db, userId, row.id)
    : {
        ids: [row.id],
        objects: row.r2Key ? [{ key: row.r2Key, nodeId: row.nodeId ?? null }] : [],
      };

  // 先物理删除 B2 对象（逐个删除，失败只记录不中断）
  for (const it of objects) {
    try {
      const storage = await getStorageForNode(db, e, it.nodeId);
      await storage.remove(it.key);
    } catch (err) {
      console.error(`删除 B2 对象失败: ${it.key}`, err);
    }
  }

  // 再删 D1 数据库记录
  const statements = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    statements.push(
      db
        .delete(files)
        .where(and(eq(files.userId, userId), inArray(files.id, slice))),
    );
  }
  await db.batch(statements as never);

  return NextResponse.json({ ok: true, deleted: ids.length });
}
