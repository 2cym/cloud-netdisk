import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";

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
      key?: string;
      uploadId?: string;
      parts?: { PartNumber: number; ETag: string }[];
      filename?: string;
      mime?: string;
      size?: number;
      parentId?: string | null;
      hash?: string;
    } | null;

    if (!body?.key || !body?.uploadId || !Array.isArray(body.parts) || body.parts.length === 0 || !body.filename) {
      return NextResponse.json({ error: "missing_params" }, { status: 400 });
    }

    const userId = session.user.id;
    const db = getDb(e);

    // 校验会话归属
    const sess = await db
      .select()
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.uploadId, body.uploadId),
          eq(uploadSessions.userId, userId),
        ),
      )
      .get();
    if (!sess) {
      return NextResponse.json({ error: "upload_session_not_found" }, { status: 404 });
    }
    if (sess.key !== body.key) {
      return NextResponse.json({ error: "key_mismatch" }, { status: 403 });
    }

    // 合并分片与落库都必须发生在会话初始化时选定的节点上
    const storage = await getStorageForNode(db, e, sess.nodeId);
    await storage.completeMultipartUpload(body.key, body.uploadId, body.parts);

    // 合并成功，写 files 表
    const now = new Date();
    const hashParam = String(body.hash ?? "").trim().toLowerCase();
    const hash = /^[a-f0-9]{64}$/.test(hashParam) ? hashParam : null;
    await db.insert(files).values({
      id: sess.id,
      userId,
      parentId: body.parentId ?? null,
      name: body.filename,
      isFolder: false,
      size: Number(body.size ?? 0),
      mime: body.mime ?? "application/octet-stream",
      r2Key: body.key,
      nodeId: sess.nodeId,
      hash,
      createdAt: now,
      updatedAt: now,
    });

    // 删除会话记录
    await db
      .delete(uploadSessions)
      .where(eq(uploadSessions.uploadId, body.uploadId));

    return NextResponse.json({ ok: true, id: sess.id }, { status: 201 });
  } catch (err: any) {
    console.error("Multipart complete error:", err);
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    return NextResponse.json(
      { error: err?.message || "complete_failed" },
      { status: 500 },
    );
  }
}