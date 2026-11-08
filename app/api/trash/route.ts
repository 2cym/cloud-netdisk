import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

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

  // 软删除会连带标记整棵子树，这里只回传"被删除的根节点"：
  // 父节点不在已删集合里的，就是这一批删除的入口（避免删一个文件夹出现 N+1 行）。
  const deletedIds = new Set(rows.map((r) => r.id));
  const roots = rows.filter(
    (r) => !r.parentId || !deletedIds.has(r.parentId),
  );

  return NextResponse.json({
    files: roots.map((r) => ({
      ...r,
      createdAt: r.createdAt?.toISOString() ?? r.createdAt,
      updatedAt: r.updatedAt?.toISOString() ?? r.updatedAt,
      deletedAt: r.deletedAt?.toISOString() ?? r.deletedAt,
    })),
  });
}

// 清空回收站：D1 批量删除 + B2 物理删除
export async function DELETE() {
  const { e, userId, email } = await resolveUser();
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

  if (rows.some((r) => r.r2Key)) {
    // 秒传会让多条记录共享同一 r2Key：先查全库是否仍有引用，再决定是否物理删除
    const allKeys = [...new Set(rows.map((r) => r.r2Key).filter(Boolean) as string[])];
    const stillUsed = new Set<string>();
    for (let i = 0; i < allKeys.length; i += 50) {
      const slice = allKeys.slice(i, i + 50);
      const refs = await db
        .select({ k: files.r2Key })
        .from(files)
        .where(inArray(files.r2Key, slice))
        .all();
      for (const r of refs) if (r.k) stillUsed.add(r.k);
    }

    // 按节点分组物理删除：不同节点用各自的 storage 客户端
    const byNode = new Map<string | null, string[]>();
    for (const r of rows) {
      if (!r.r2Key || stillUsed.has(r.r2Key)) continue;
      const list = byNode.get(r.nodeId ?? null) ?? [];
      list.push(r.r2Key);
      byNode.set(r.nodeId ?? null, list);
    }
    await Promise.allSettled(
      [...byNode.entries()].map(async ([nodeId, ks]) => {
        const storage = await getStorageForNode(db, e, nodeId);
        await Promise.allSettled(ks.map((k) => storage.remove(k)));
      }),
    );
  }

  await writeAuditLog(
    e,
    { id: userId, email },
    AUDIT_ACTIONS.trashEmpty,
    null,
    { purged: ids.length },
  );

  return NextResponse.json({ ok: true, purged: ids.length });
}