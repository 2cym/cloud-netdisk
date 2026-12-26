import { NextResponse } from "next/server";
import { eq, sql } from "drizzle-orm";
import { files, storageNodes } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";

export const runtime = "nodejs";

export async function GET() {
  const authz = await requirePermission("manage_nodes_read");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;
  const rows = await db
    .select()
    .from(storageNodes)
    .all();

  // 按节点聚合未删除文件占用（文件夹 size 恒为 0，无需排除）
  const grouped = await db
    .select({
      nodeId: files.nodeId,
      used: sql<number>`coalesce(sum(${files.size}), 0)`,
    })
    .from(files)
    .where(eq(files.isDeleted, false))
    .groupBy(files.nodeId)
    .all();

  const usage = new Map<string, number>();
  let unassignedBytes = 0;
  let totalUsedBytes = 0;
  for (const g of grouped) {
    const used = Number(g.used ?? 0);
    totalUsedBytes += used;
    if (g.nodeId == null) {
      // 历史文件未记录节点，实际落在环境变量指向的默认 B2 桶
      unassignedBytes += used;
    } else {
      usage.set(g.nodeId, used);
    }
  }

  // 密钥类字段绝不回传：accessKey 只露前 4 位，secretKey 只暴露是否已配置
  const nodes = rows.map((n) => ({
    id: n.id,
    name: n.name,
    endpoint: n.endpoint,
    region: n.region,
    bucketName: n.bucketName,
    accessKeyMasked: maskKey(n.accessKey),
    hasSecret: Boolean(n.secretKey),
    isActive: Boolean(n.isActive),
    // 默认节点标识：新建文件优先落到它（至多一个，由数据库部分唯一索引保证）
    isDefault: Boolean(n.isDefault),
    usedBytes: usage.get(n.id) ?? 0,
  }));

  return NextResponse.json({ nodes, totalUsedBytes, unassignedBytes });
}

function maskKey(key: string) {
  if (!key) return "";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}****${key.slice(-2)}`;
}

const B2_DEFAULTS = {
  endpoint: "https://s3.us-west-004.backblazeb2.com",
  region: "us-west-004",
};

export async function POST(req: Request) {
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
    /** 是否把新节点直接设为默认节点 */
    isDefault?: boolean;
  } | null;

  if (!body?.accessKey || !body?.secretKey) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }

  // 前端可传任意 S3 兼容服务商的 endpoint/region；未传时回退到 B2 默认值
  const accessKey = body.accessKey.trim();
  const secretKey = body.secretKey;
  const endpoint = (body.endpoint?.trim() || B2_DEFAULTS.endpoint).replace(/\/+$/, "");
  const region = body.region?.trim() || B2_DEFAULTS.region;

  // Endpoint 必须是 http(s) 地址，避免写入脏数据（如残留的 <region> 占位符）
  if (!/^https?:\/\/[^\s<>]+$/i.test(endpoint)) {
    return NextResponse.json({ error: "invalid_endpoint" }, { status: 400 });
  }

  const isB2Default = endpoint === B2_DEFAULTS.endpoint;
  const bucketName =
    body.bucketName?.trim() ||
    (isB2Default
      ? authz.ctx.e.B2_BUCKET_NAME || process.env.B2_BUCKET_NAME || ""
      : "");

  // 非 B2 默认节点没有可回退的桶名：必须显式提供，否则会误指向 B2 的桶
  if (!bucketName) {
    return NextResponse.json({ error: "bucket_required" }, { status: 400 });
  }

  const name = body.name?.trim() || `节点-${Date.now()}`;

  const id = crypto.randomUUID();
  const isDefault = body.isDefault === true;

  if (isDefault) {
    // 新节点直接作为默认：先清掉旧的默认，再插入新的默认。
    // 放在同一个 batch 里（D1 的 batch 是事务性的），配合数据库的部分唯一索引，
    // 保证「至多一个默认节点」在并发下也成立。
    const statements = [
      db.update(storageNodes).set({ isDefault: false }),
      db.insert(storageNodes).values({
        id,
        name,
        endpoint,
        region,
        accessKey,
        secretKey,
        bucketName,
        isActive: true,
        isDefault: true,
      }),
    ];
    await db.batch(statements as any);
    return NextResponse.json({ ok: true, id, isDefault: true }, { status: 201 });
  }

  await db.insert(storageNodes).values({
    id,
    name,
    endpoint,
    region,
    accessKey,
    secretKey,
    bucketName,
    isActive: true,
    isDefault: false,
  });

  return NextResponse.json({ ok: true, id, isDefault: false }, { status: 201 });
}