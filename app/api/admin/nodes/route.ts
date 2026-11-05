import { NextResponse } from "next/server";
import { storageNodes } from "@/drizzle/schema";
import { requireAdmin } from "@/lib/admin";

export const runtime = "nodejs";

export async function GET() {
  const { db } = await requireAdmin();
  const rows = await db
    .select()
    .from(storageNodes)
    .all();

  // secretKey 绝不明文返回：只暴露是否已配置
  const nodes = rows.map((n) => ({
    id: n.id,
    name: n.name,
    endpoint: n.endpoint,
    region: n.region,
    bucketName: n.bucketName,
    accessKey: n.accessKey,
    hasSecret: Boolean(n.secretKey),
    isActive: Boolean(n.isActive),
  }));
  return NextResponse.json({ nodes });
}

export async function POST(req: Request) {
  const { db } = await requireAdmin();
  const body = (await req.json().catch(() => null)) as {
    name?: string;
    endpoint?: string;
    region?: string;
    accessKey?: string;
    secretKey?: string;
    bucketName?: string;
  } | null;

  if (!body?.name || !body?.endpoint || !body?.accessKey || !body?.secretKey || !body?.bucketName) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }

  const id = crypto.randomUUID();
  await db.insert(storageNodes).values({
    id,
    name: body.name.trim(),
    endpoint: body.endpoint.trim().replace(/\/+$/, ""),
    region: (body.region || "us-west-004").trim(),
    accessKey: body.accessKey.trim(),
    secretKey: body.secretKey,
    bucketName: body.bucketName.trim(),
    isActive: true,
  });

  return NextResponse.json({ ok: true, id }, { status: 201 });
}