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
    const key = url.searchParams.get("key") || "";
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
    const storage = createStorage(e);
    // 直接透传 ReadableStream，绝不读进内存（避免 1102）
    const { etag } = await storage.uploadPart(
      key,
      uploadId,
      partNumber,
      req.body as ReadableStream,
      contentLength ? Number(contentLength) : undefined,
    );

    return NextResponse.json({ etag }, { status: 200 });
  } catch (err: any) {
    console.error("Multipart part error:", err);
    return NextResponse.json(
      { error: err?.message || "part_failed" },
      { status: 500 },
    );
  }
}