import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { eq, and } from "drizzle-orm";

export const runtime = "nodejs";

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
    // key 在 URL query 里会被编码（%2F = /），发给 B2 前必须完整解码，否则路径对不上
    const key = decodeURIComponent(url.searchParams.get("key") || "");
    const uploadId = url.searchParams.get("uploadId") || "";
    const partNumber = Number(url.searchParams.get("partNumber") || "0");

    if (!key || !uploadId || !partNumber) {
      return NextResponse.json({ error: "missing_params" }, { status: 400 });
    }
    if (!req.body) {
      return NextResponse.json({ error: "empty_body" }, { status: 400 });
    }

    // 校验该 uploadId 属于当前用户，且 key 与会话记录严格一致
    const db = getDb(e);
    const sess = await db
      .select({ id: uploadSessions.id, key: uploadSessions.key, nodeId: uploadSessions.nodeId })
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.uploadId, uploadId),
          eq(uploadSessions.userId, session.user.id),
        ),
      )
      .get();
    if (!sess) {
      return NextResponse.json({ error: "upload_session_not_found" }, { status: 404 });
    }
    if (sess.key !== key) {
      return NextResponse.json({ error: "key_mismatch" }, { status: 403 });
    }

    // 分片必须发往会话初始化时选定的节点（sess.nodeId），
    // 节点缺失时明确报错，绝不改发到其它节点
    const storage = await getStorageForNode(db, e, sess.nodeId);
    // Workers 的 fetch 发流式 body 会被强制 chunked 且不收 Content-Length → B2 报 411。
    // 分片仅 5MB，读进内存（ArrayBuffer）后显式带 Content-Length 才能破局。
    const buffer = await req.arrayBuffer();
    const { etag } = await storage.uploadPart(
      key,
      uploadId,
      partNumber,
      buffer,
      buffer.byteLength,
    );

    return NextResponse.json({ etag }, { status: 200 });
  } catch (err: any) {
    // 打印完整底层报错，便于在 CF 实时日志排查
    console.error("Multipart part error:", err);
    console.error("Multipart part detail:", err?.stack || err);
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    return NextResponse.json(
      { error: err?.message || "part_failed" },
      { status: 500 },
    );
  }
}