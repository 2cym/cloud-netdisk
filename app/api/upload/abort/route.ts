import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";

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
    } | null;

    if (!body?.key || !body?.uploadId) {
      return NextResponse.json({ error: "missing_params" }, { status: 400 });
    }

    const db = getDb(e);
    const sess = await db
      .select()
      .from(uploadSessions)
      .where(
        and(
          eq(uploadSessions.uploadId, body.uploadId),
          eq(uploadSessions.userId, session.user.id),
        ),
      )
      .get();

    // 尽力清理云端分片，忽略失败
    const storage = await getStorageForNode(db, e, sess?.nodeId);
    await storage.abortMultipartUpload(body.key, body.uploadId).catch(() => {});

    // 删除会话记录
    if (sess) {
      await db
        .delete(uploadSessions)
        .where(eq(uploadSessions.uploadId, body.uploadId));
    }

    return NextResponse.json({ ok: true });
  } catch (err: any) {
    console.error("Multipart abort error:", err);
    return NextResponse.json(
      { error: err?.message || "abort_failed" },
      { status: 500 },
    );
  }
}