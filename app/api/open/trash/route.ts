export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { collectSubtree } from "@/lib/file-tree";
import { getStorageForNode } from "@/lib/storage-nodes";

const CHUNK = 50;

/**
 * GET /api/open/trash
 * 回收站列表（含隐藏在该目录下的子项，parentId 可用于在客户端重建层级）。
 */
export async function GET(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { db, userId } = authz.ctx;

  const rows = await db
    .select({
      id: files.id,
      parentId: files.parentId,
      name: files.name,
      isFolder: files.isFolder,
      size: files.size,
      mime: files.mime,
      deletedAt: files.deletedAt,
    })
    .from(files)
    .where(and(eq(files.userId, userId), eq(files.isDeleted, true)))
    .orderBy(desc(files.deletedAt))
    .all();

  return NextResponse.json({
    count: rows.length,
    files: rows.map((r) => ({
      ...r,
      deletedAt: r.deletedAt?.toISOString() ?? null,
    })),
  });
}

/**
 * POST /api/open/trash
 * Body: { id, action: "restore" | "delete" }
 * - restore：恢复到原目录；原目录已被删除时回退到根目录，重名返回 409
 * - delete ：彻底删除（含子树），并清理 B2 对象（带跨记录引用检查）
 */
export async function POST(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { e, db, userId } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    id?: string;
    action?: "restore" | "delete";
  } | null;

  const id = body?.id ?? "";
  const action = body?.action;

  if (!id) return NextResponse.json({ error: "id_required" }, { status: 400 });
  if (action !== "restore" && action !== "delete") {
    return NextResponse.json({ error: "invalid_action" }, { status: 400 });
  }

  const node = await db
    .select()
    .from(files)
    .where(
      and(eq(files.id, id), eq(files.userId, userId), eq(files.isDeleted, true)),
    )
    .get();

  if (!node) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // ---------- 恢复 ----------
  if (action === "restore") {
    let targetParentId = node.parentId;
    if (targetParentId) {
      const parent = await db
        .select({ id: files.id, isFolder: files.isFolder })
        .from(files)
        .where(
          and(
            eq(files.id, targetParentId),
            eq(files.userId, userId),
            eq(files.isDeleted, false),
          ),
        )
        .get();
      // 原目录还在回收站里：恢复到根目录，避免挂到不可见节点下
      if (!parent || !parent.isFolder) targetParentId = null;
    }

    const dup = await db
      .select({ id: files.id })
      .from(files)
      .where(
        and(
          eq(files.userId, userId),
          eq(files.isDeleted, false),
          eq(files.name, node.name),
          targetParentId
            ? eq(files.parentId, targetParentId)
            : isNull(files.parentId),
        ),
      )
      .get();

    if (dup && dup.id !== node.id) {
      return NextResponse.json({ error: "name_exists" }, { status: 409 });
    }

    const ids = node.isFolder
      ? (await collectSubtree(db, userId, node.id)).ids
      : [node.id];

    for (let i = 0; i < ids.length; i += CHUNK) {
      await db
        .update(files)
        .set({ isDeleted: false, deletedAt: null })
        .where(
          and(eq(files.userId, userId), inArray(files.id, ids.slice(i, i + CHUNK))),
        )
        .run();
    }

    // 根节点可能被移动到根目录
    if (targetParentId !== node.parentId) {
      await db
        .update(files)
        .set({ parentId: targetParentId })
        .where(and(eq(files.id, node.id), eq(files.userId, userId)))
        .run();
    }

    return NextResponse.json({
      ok: true,
      restored: ids.length,
      parentId: targetParentId,
    });
  }

  // ---------- 彻底删除 ----------
  const ids = node.isFolder
    ? (await collectSubtree(db, userId, node.id)).ids
    : [node.id];

  // 先取出所有对象键（主文件 + 缩略图），再删记录
  const objects = new Map<string, string | null>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db
      .select({
        r2Key: files.r2Key,
        thumbnailKey: files.thumbnailKey,
        nodeId: files.nodeId,
      })
      .from(files)
      .where(
        and(eq(files.userId, userId), inArray(files.id, ids.slice(i, i + CHUNK))),
      )
      .all();

    for (const r of rows) {
      if (r.r2Key && !objects.has(r.r2Key)) objects.set(r.r2Key, r.nodeId ?? null);
      if (r.thumbnailKey && !objects.has(r.thumbnailKey)) {
        objects.set(r.thumbnailKey, r.nodeId ?? null);
      }
    }
  }

  for (let i = 0; i < ids.length; i += CHUNK) {
    await db
      .delete(files)
      .where(
        and(eq(files.userId, userId), inArray(files.id, ids.slice(i, i + CHUNK))),
      )
      .run();
  }

  let removed = 0;
  if (objects.size > 0) {
    // 秒传会让多条记录共享同一对象，先查全库剩余引用
    const keys = [...objects.keys()];
    const stillUsed = new Set<string>();
    for (let i = 0; i < keys.length; i += CHUNK) {
      const slice = keys.slice(i, i + CHUNK);
      const byMain = await db
        .select({ k: files.r2Key })
        .from(files)
        .where(inArray(files.r2Key, slice))
        .all();
      const byThumb = await db
        .select({ k: files.thumbnailKey })
        .from(files)
        .where(inArray(files.thumbnailKey, slice))
        .all();
      for (const r of byMain) if (r.k) stillUsed.add(r.k);
      for (const r of byThumb) if (r.k) stillUsed.add(r.k);
    }

    const byNode = new Map<string | null, string[]>();
    for (const [key, nodeId] of objects) {
      if (stillUsed.has(key)) continue;
      const list = byNode.get(nodeId) ?? [];
      list.push(key);
      byNode.set(nodeId, list);
    }

    await Promise.allSettled(
      [...byNode.entries()].map(async ([nodeId, ks]) => {
        let storage;
        try {
          storage = await getStorageForNode(db, e, nodeId);
        } catch (err) {
          console.error(`[open/trash] 跳过节点 ${nodeId ?? "(env 兜底)"} 的对象删除`, err);
          return;
        }
        await Promise.allSettled(
          ks.map(async (k) => {
            try {
              await storage.remove(k);
              removed += 1;
            } catch (err) {
              console.error("[open/trash] 删除对象失败", k, err);
            }
          }),
        );
      }),
    );
  }

  return NextResponse.json({
    ok: true,
    deleted: ids.length,
    objectsRemoved: removed,
  });
}
