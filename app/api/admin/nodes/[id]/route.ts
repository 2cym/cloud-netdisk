import { NextResponse } from "next/server";
import { and, eq, ne, sql } from "drizzle-orm";
import { files, storageNodes, uploadSessions } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";
import {
  assertCanSetDefault,
  StorageNodeError,
  storageErrorStatus,
} from "@/lib/storage-node-policy";

export const runtime = "nodejs";

/**
 * 节点状态操作：启用/停用、设为默认/取消默认。
 *
 * 默认节点相关的保护规则（与 lib/storage-node-policy.ts 的纯函数一致）：
 * - 停用节点不能设为默认；配置不完整的节点也不能设为默认；
 * - 默认节点不能直接停用或删除，必须先切换或取消默认；
 * - 切换默认用**同一个 D1 batch**写入，配合数据库的部分唯一索引，
 *   保证并发切换后仍然至多一个默认节点。
 */
export async function POST(
  req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_nodes_write");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const body = (await req.json().catch(() => null)) as {
    isActive?: boolean;
    isDefault?: boolean;
  } | null;

  const wantsActive = typeof body?.isActive === "boolean" ? body.isActive : null;
  const wantsDefault = typeof body?.isDefault === "boolean" ? body.isDefault : null;
  if (wantsActive === null && wantsDefault === null) {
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

  // 组合校验：不能一边停用一边设为默认（自相矛盾）
  if (wantsActive === false && wantsDefault === true) {
    return nodeGuardError(
      new StorageNodeError(
        "default_node_invalid",
        "不能把一个即将停用的节点设为默认节点",
        row.id,
        row.name,
      ),
    );
  }

  // 设为默认：节点必须处于启用状态且配置完整
  if (wantsDefault === true) {
    try {
      assertCanSetDefault(row);
    } catch (err) {
      return nodeGuardError(err);
    }
  }

  // 停用默认节点：必须先切换或取消默认（同一请求里显式取消默认则允许）
  if (wantsActive === false && row.isDefault && wantsDefault !== false) {
    return nodeGuardError(
      new StorageNodeError(
        "default_node_disable_blocked",
        `节点「${row.name}」是默认节点，请先把它切换给别的节点或取消默认，再停用`,
        row.id,
        row.name,
      ),
    );
  }

  const statements: any[] = [];

  if (wantsDefault !== null) {
    if (wantsDefault) {
      // 设为默认：**清旧 + 置新必须写在同一个 batch 里**。
      //
      // 注意这里刻意**不**先查「当前哪些节点是默认」再逐个 UPDATE：
      // 那样的读-改-写发生在事务之外，并发切换时两个请求会各自看到
      // 「没有别的默认节点」，最后各自单条 UPDATE 把两个节点置成默认，
      // 由唯一索引直接报错（实测会抛 UNIQUE constraint failed）。
      // 改成「无条件清掉除目标外的所有默认标记」后，清与置在同一个事务里，
      // 不存在那个窗口。
      statements.push(
        db
          .update(storageNodes)
          .set({ isDefault: false })
          .where(and(eq(storageNodes.isDefault, true), ne(storageNodes.id, row.id))),
      );
      statements.push(
        db
          .update(storageNodes)
          .set({ isDefault: true })
          .where(eq(storageNodes.id, row.id)),
      );
    } else {
      statements.push(
        db
          .update(storageNodes)
          .set({ isDefault: false })
          .where(eq(storageNodes.id, row.id)),
      );
    }
  }

  if (wantsActive !== null) {
    statements.push(
      db
        .update(storageNodes)
        .set({ isActive: wantsActive })
        .where(eq(storageNodes.id, row.id)),
    );
  }

  if (statements.length === 1) {
    await statements[0].run();
  } else {
    // D1 的 db.batch 是**事务性**的：任一语句失败则整批回滚，
    // 这正是「切换默认节点」需要的原子性保证。
    // drizzle 的类型签名要求 tuple，这里用 any 断言保持运行时行为不变。
    try {
      await (db as any).batch(statements);
    } catch (err) {
      // 并发切换时唯一索引会拦下第二个默认节点：
      // 对外必须给出可读冲突提示，而不是 500。
      if (isUniqueViolation(err)) {
        return NextResponse.json(
          {
            error: "default_node_conflict",
            message: "默认节点切换发生冲突（可能有并发操作），请重试",
          },
          { status: 409 },
        );
      }
      throw err;
    }
  }

  return NextResponse.json({
    ok: true,
    isActive: wantsActive ?? Boolean(row.isActive),
    isDefault: wantsDefault ?? Boolean(row.isDefault),
  });
}

/** 把 StorageNodeError 翻译成管理 API 的 JSON 响应。 */
function nodeGuardError(err: unknown): NextResponse {
  if (err instanceof StorageNodeError) {
    const { status, error } = storageErrorStatus(err.code);
    return NextResponse.json({ error, message: err.message }, { status });
  }
  return NextResponse.json({ error: "storage_error" }, { status: 500 });
}

/** 是否为数据库唯一约束冲突（D1/SQLite 的报错文本都含 UNIQUE constraint failed）。 */
function isUniqueViolation(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /UNIQUE constraint failed|constraint failed: storage_nodes\.is_default/i.test(msg);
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
    .select({ id: storageNodes.id, name: storageNodes.name, isDefault: storageNodes.isDefault })
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 默认节点不能直接删除：必须先切换或取消默认，否则新写入会失去落点
  if (row.isDefault) {
    return nodeGuardError(
      new StorageNodeError(
        "default_node_delete_blocked",
        `节点「${row.name}」是默认节点，请先把它切换给别的节点或取消默认，再删除`,
        row.id,
        row.name,
      ),
    );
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
