import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { storageKey } from "@/lib/storage";
import { pickStorageForWrite } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { checkQuota } from "@/lib/quota";

export const runtime = "nodejs";

export async function POST(req: Request) {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const e = env as unknown as Env;
    const { auth } = createAuth(e);
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }

    const body = (await req.json().catch(() => null)) as {
      filename?: string;
      mime?: string;
      size?: number;
      parentId?: string | null;
    } | null;

    if (!body?.filename) {
      return NextResponse.json({ error: "filename_required" }, { status: 400 });
    }

    const userId = session.user.id;
    const db = getDb(e);

    // 配额校验：主管理员豁免；普通用户已用 + 本次 > 配额则 403
    const quota = await checkQuota(
      db,
      userId,
      session.user.email,
      Number(body.size ?? 0),
    );
    if (!quota.ok) {
      return NextResponse.json(
        { error: "存储配额不足", used: quota.used, quota: quota.quota },
        { status: 403 },
      );
    }

    const fileId = crypto.randomUUID();
    const key = storageKey(userId, fileId, body.filename);
    // 多节点：在启用节点中选择一个创建分片会话，并把 nodeId 记入会话。
    // 后续 part / complete / abort 全部以会话里的 nodeId 为准，
    // 保证一个分片上传的生命周期内始终落在同一个节点上。
    const target = await pickStorageForWrite(db, e);
    const storage = target.storage;
    const nodeId = target.nodeId;
    const uploadId = await storage.createMultipartUpload(
      key,
      body.mime || "application/octet-stream",
    );

    await db.insert(uploadSessions).values({
      id: fileId,
      userId,
      key,
      uploadId,
      nodeId,
      status: "uploading",
      createdAt: new Date(),
    });

    return NextResponse.json({ uploadId, key, fileId }, { status: 201 });
  } catch (err: any) {
    console.error("Multipart init error:", err);
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    return NextResponse.json(
      { error: err?.message || "init_failed" },
      { status: 500 },
    );
  }
}