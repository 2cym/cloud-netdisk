import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { uploadSessions } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { createStorage, storageKey } from "@/lib/storage";
import { getActiveNode } from "@/lib/storage-nodes";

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
    const fileId = crypto.randomUUID();
    const key = storageKey(userId, fileId, body.filename);

    const db = getDb(e);
    // 多节点：选第一个启用的节点实例化客户端，并把 nodeId 记入会话
    const node = await getActiveNode(db);
    const storage = node ? createStorage(node) : createStorage(null, e);
    const nodeId = node?.id ?? null;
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
    return NextResponse.json(
      { error: err?.message || "init_failed" },
      { status: 500 },
    );
  }
}