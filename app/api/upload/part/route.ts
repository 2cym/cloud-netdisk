import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { createStorage } from "@/lib/storage";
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
      .select({ id: uploadSessions.id, key: uploadSessions.key })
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

    const contentLength = req.headers.get("content-length");
    // Workers 边缘转发流式请求时常不带 Content-Length，优先用请求头，拿不到就回退到 query 的 size
    const sizeParam = Number(url.searchParams.get("size") || "0");
    const partSize =
      contentLength && Number(contentLength) > 0
        ? Number(contentLength)
        : sizeParam > 0
          ? sizeParam
          : undefined;
    if (!partSize) {
      return NextResponse.json({ error: "missing_content_length" }, { status: 411 });
    }

    const storage = createStorage(e);
    // 直接透传 ReadableStream，绝不读进内存（避免 1102）。
    // Content-Length 必须转发给 B2：分片大小缺失会被 B2 拒（411 MissingContentLength）。
    const { etag } = await storage.uploadPart(
      key,
      uploadId,
      partNumber,
      req.body as ReadableStream,
      partSize,
    );

    return NextResponse.json({ etag }, { status: 200 });
  } catch (err: any) {
    // 打印完整底层报错，便于在 CF 实时日志排查
    console.error("Multipart part error:", err);
    console.error("Multipart part detail:", err?.stack || err);
    return NextResponse.json(
      { error: err?.message || "part_failed" },
      { status: 500 },
    );
  }
}