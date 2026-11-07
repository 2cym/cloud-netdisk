import { NextResponse } from "next/server";
import { storageNodes } from "@/drizzle/schema";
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
  }));
  return NextResponse.json({ nodes });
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
  } | null;

  if (!body?.accessKey || !body?.secretKey) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }

  // 缺省兜底：Endpoint / Region / Bucket / 名称未填时自动补全为 B2 默认值
  const accessKey = body.accessKey.trim();
  const secretKey = body.secretKey;
  const endpoint = (body.endpoint?.trim() || B2_DEFAULTS.endpoint).replace(/\/+$/, "");
  const region = body.region?.trim() || B2_DEFAULTS.region;
  const bucketName =
    body.bucketName?.trim() ||
    authz.ctx.e.B2_BUCKET_NAME ||
    process.env.B2_BUCKET_NAME ||
    "";
  const name = body.name?.trim() || `B2-节点-${Date.now()}`;

  const id = crypto.randomUUID();
  await db.insert(storageNodes).values({
    id,
    name,
    endpoint,
    region,
    accessKey,
    secretKey,
    bucketName,
    isActive: true,
  });

  return NextResponse.json({ ok: true, id }, { status: 201 });
}