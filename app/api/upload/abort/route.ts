import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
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

    // 尽力清理云端分片，忽略失败。
    // 必须用会话记录里的 nodeId：中止请求要把分片撤回到当初创建它的那个节点上。
    // 找不到会话时不执行任何远端操作，避免拿错误的上传 id 打到别的桶。
    if (sess) {
      try {
        const storage = await getStorageForNode(db, e, sess.nodeId);
        await storage.abortMultipartUpload(sess.key, sess.uploadId).catch(() => {});
      } catch (err) {
        const resp = storageErrorResponse(err);
        if (resp) return resp;
        console.error("Multipart abort cleanup error:", err);
      }

      // 删除会话记录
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