export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { and, eq, isNull } from "drizzle-orm";
import { files } from "@/drizzle/schema";
import { requireApiUser } from "@/lib/authz";
import { storageKey } from "@/lib/storage";
import { pickStorageForWrite } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { checkQuota } from "@/lib/quota";

/**
 * PUT /api/open/upload?name=xxx&parentId=yyy
 * 请求体为文件二进制流，行为与 Web 端 /api/upload 一致：
 * 配额校验 → 同目录重名拦截 → 流式写入 B2 → 落库。
 */
export async function PUT(req: Request) {
  const authz = await requireApiUser(req);
  if (!authz.ok) return authz.response;
  const { e, db, userId } = authz.ctx;

  const url = new URL(req.url);
  const name = (url.searchParams.get("name") ?? "").trim();
  const parentId = url.searchParams.get("parentId") || null;
  const mime = req.headers.get("content-type") || "application/octet-stream";

  const hashParam = (url.searchParams.get("hash") ?? "").trim().toLowerCase();
  const hash = /^[a-f0-9]{64}$/.test(hashParam) ? hashParam : null;

  if (!name) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }
  if (!req.body) {
    return NextResponse.json({ error: "empty_body" }, { status: 400 });
  }

  const declared = Number(req.headers.get("content-length") ?? "0");
  const size = Number.isFinite(declared) && declared > 0 ? declared : 0;

  const quota = await checkQuota(db, userId, authz.ctx.email, size);
  if (!quota.ok) {
    return NextResponse.json(
      { error: "quota_exceeded", used: quota.used, quota: quota.quota },
      { status: 403 },
    );
  }

  const dup = await db
    .select({ id: files.id })
    .from(files)
    .where(
      parentId
        ? and(
            eq(files.userId, userId),
            eq(files.parentId, parentId),
            eq(files.name, name),
            eq(files.isDeleted, false),
          )
        : and(
            eq(files.userId, userId),
            isNull(files.parentId),
            eq(files.name, name),
            eq(files.isDeleted, false),
          ),
    )
    .get();

  if (dup) {
    return NextResponse.json({ error: "name_exists" }, { status: 409 });
  }

  const fileId = crypto.randomUUID();
  const key = storageKey(userId, fileId, name);

  // 新文件：只在启用节点中选择，并记录 nodeId
  const target = await pickStorageForWrite(db, e);
  const storage = target.storage;
  const nodeId = target.nodeId;

  try {
    await storage.put(key, req.body, mime, size);
  } catch (err) {
    console.error("[open/upload] 写入失败", err);
    return NextResponse.json({ error: "storage_failed" }, { status: 502 });
  }

  const now = new Date();
  try {
    await db.insert(files).values({
      id: fileId,
      userId,
      parentId,
      name,
      isFolder: false,
      size,
      mime,
      r2Key: key,
      nodeId,
      hash,
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    // 落库失败则回收刚写入的对象，避免产生孤儿文件
    await storage.remove(key).catch(() => {});
    console.error("[open/upload] 落库失败", err);
    return NextResponse.json({ error: "db_failed" }, { status: 500 });
  }

  return NextResponse.json({ id: fileId, name, size, mime }, { status: 201 });
}
