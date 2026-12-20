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

/**
 * 编辑节点配置。
 *
 * 保护规则（防止「节点配置修改」意外破坏已有文件）：
 * - 节点上已经存在文件或上传会话时，**禁止修改 endpoint 与 bucketName**。
 *   对象实际存放位置由 endpoint + bucket 决定，改了等于把历史文件指向另一个桶，
 *   这些文件将永久无法访问，且不可逆。
 * - 名称、Region、Access Key / Secret Key 允许修改：
 *   密钥轮换（换新 key 但指向同一个桶）不会影响已有对象的可达性。
 */
export async function PUT(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_nodes_write");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    name?: string;
    endpoint?: string;
    region?: string;
    accessKey?: string;
    secretKey?: string;
    bucketName?: string;
  } | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  const row = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const patch: Partial<typeof storageNodes.$inferInsert> = {};

  if (typeof body.name === "string" && body.name.trim()) {
    patch.name = body.name.trim();
  }
  if (typeof body.region === "string" && body.region.trim()) {
    patch.region = body.region.trim();
  }
  if (typeof body.accessKey === "string" && body.accessKey.trim()) {
    patch.accessKey = body.accessKey.trim();
  }
  // 密钥留空表示「不修改」，避免前端不回显密钥时把节点改坏
  if (typeof body.secretKey === "string" && body.secretKey) {
    patch.secretKey = body.secretKey;
  }

  const newEndpoint =
    typeof body.endpoint === "string" && body.endpoint.trim()
      ? body.endpoint.trim().replace(/\/+$/, "")
      : null;
  const newBucket =
    typeof body.bucketName === "string" && body.bucketName.trim()
      ? body.bucketName.trim()
      : null;

  if (newEndpoint !== null || newBucket !== null) {
    if (newEndpoint !== null && !/^https?:\/\/[^\s<>]+$/i.test(newEndpoint)) {
      return NextResponse.json({ error: "invalid_endpoint" }, { status: 400 });
    }

    // 已有文件/会话引用时，禁止改变对象所在位置
    const endpointChanged = newEndpoint !== null && newEndpoint !== row.endpoint;
    const bucketChanged = newBucket !== null && newBucket !== row.bucketName;
    if (endpointChanged || bucketChanged) {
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
            error: "node_location_locked",
            files: fileCount,
            uploadSessions: sessionCount,
          },
          { status: 409 },
        );
      }
    }

    if (newEndpoint !== null) patch.endpoint = newEndpoint;
    if (newBucket !== null) patch.bucketName = newBucket;
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "no_changes" }, { status: 400 });
  }

  await db
    .update(storageNodes)
    .set(patch)
    .where(eq(storageNodes.id, params.id))
    .run();

  return NextResponse.json({ ok: true });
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
