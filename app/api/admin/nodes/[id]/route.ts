import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { files, storageNodes, uploadSessions } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";

export const runtime = "nodejs";

export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_nodes_write");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    isActive?: boolean;
  } | null;
  if (typeof body?.isActive !== "boolean") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  const row = await db
    .select({ id: storageNodes.id })
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  await db
    .update(storageNodes)
    .set({ isActive: body.isActive })
    .where(eq(storageNodes.id, params.id))
    .run();

  return NextResponse.json({ ok: true, isActive: body.isActive });
}

export async function DELETE(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_nodes_write");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const row = await db
    .select({ id: storageNodes.id, name: storageNodes.name })
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 删除前必须确认没有文件/分片会话仍然指向该节点：
  // 否则 nodeId 会变成悬挂引用，下载会静默回退到 env 兜底而指向错误 endpoint。
  const [fileRef, sessionRef] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)` })
      .from(files)
      .where(eq(files.nodeId, params.id))
      .get(),
    db
      .select({ n: sql<number>`count(*)` })
      .from(uploadSessions)
      .where(eq(uploadSessions.nodeId, params.id))
      .get(),
  ]);

  const fileCount = Number(fileRef?.n ?? 0);
  const sessionCount = Number(sessionRef?.n ?? 0);
  if (fileCount > 0 || sessionCount > 0) {
    return NextResponse.json(
      {
        error: "node_in_use",
        files: fileCount,
        uploadSessions: sessionCount,
      },
      { status: 400 },
    );
  }

  await db.delete(storageNodes).where(eq(storageNodes.id, params.id));
  return NextResponse.json({ ok: true });
}
