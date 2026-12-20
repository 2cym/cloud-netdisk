export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNull } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { storageKey } from "@/lib/storage";
import { pickStorageForWrite } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { checkQuota } from "@/lib/quota";


export async function PUT(req: Request) {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const e = env as unknown as Env;

    const { auth } = createAuth(e);
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const url = new URL(req.url);
    const name = (url.searchParams.get("name") ?? "").trim();
    const parentId = url.searchParams.get("parentId") || null;
    const mime = req.headers.get("content-type") || "application/octet-stream";
    const userId = session.user.id;

    // 前端 Web Worker 计算的 SHA-256（非法值直接丢弃，不阻断上传）
    const hashParam = (url.searchParams.get("hash") ?? "").trim().toLowerCase();
    const hash = /^[a-f0-9]{64}$/.test(hashParam) ? hashParam : null;

    if (!name) {
      return NextResponse.json({ error: "name_required" }, { status: 400 });
    }
    if (!req.body) {
      return NextResponse.json({ error: "empty_body" }, { status: 400 });
    }

    const db = getDb(e);

    // 1. 提前提取文件大小
    const declared = Number(req.headers.get("content-length") ?? "0");
    const size = Number.isFinite(declared) && declared > 0 ? declared : 0;

    // 2. 配额校验：主管理员豁免；普通用户已用 + 本次 > 配额则 403
    const quota = await checkQuota(db, userId, session.user.email, size);
    if (!quota.ok) {
      return NextResponse.json(
        { error: "存储配额不足", used: quota.used, quota: quota.quota },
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
            )
          : and(
              eq(files.userId, userId),
              isNull(files.parentId),
              eq(files.name, name),
            ),
      )
      .get();
    if (dup) {
      return NextResponse.json({ error: "name_exists" }, { status: 409 });
    }

    const fileId = crypto.randomUUID();
    const key = storageKey(userId, fileId, name);

    // 3. 多节点：在启用节点中选择一个，并把它记到文件记录上（nodeId）。
    //    停用节点不会收到新文件；没有任何启用节点时明确报错，而不是悄悄写进未知桶。
    const target = await pickStorageForWrite(db, e);
    const storage = target.storage;
    const nodeId = target.nodeId;
    // 4. 把 size 作为第四个参数传给 put，满足 B2 的 Content-Length 要求
    await storage.put(key, req.body, mime, size);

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
      // 如果数据库写入失败，把刚传上去的垃圾文件删了
      await storage.remove(key).catch(() => {});
      throw err;
    }

    return NextResponse.json({ id: fileId, name, size, mime }, { status: 201 });
  } catch (error: any) {
    console.error("Upload Error:", error);
    const resp = storageErrorResponse(error);
    if (resp) return resp;
    return NextResponse.json(
      { error: error.message || "internal_server_error" },
      { status: 500 }
    );
  }
}