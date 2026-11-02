import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { verifyPassword, sha256Hex } from "@/lib/crypto";

export const runtime = "nodejs";

export async function GET(
  _req: Request,
  { params }: { params: { token: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const db = getDb(e);

  const share = await db
    .select()
    .from(shares)
    .where(eq(shares.token, params.token))
    .get();
  if (!share) {
    return NextResponse.json({ error: "share_not_found" }, { status: 404 });
  }

  const file = await db
    .select()
    .from(files)
    .where(eq(files.id, share.fileId))
    .get();
  if (!file || file.isDeleted) {
    return NextResponse.json({ error: "file_unavailable" }, { status: 404 });
  }
  if (share.expiresAt && share.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "share_expired" }, { status: 410 });
  }

  return NextResponse.json({
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    requiresPassword: share.password != null,
  });
}

// 校验密码：成功则返回可写入 cookie 的校验令牌
export async function POST(
  req: Request,
  { params }: { params: { token: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const db = getDb(e);

  const share = await db
    .select()
    .from(shares)
    .where(eq(shares.token, params.token))
    .get();
  if (!share) {
    return NextResponse.json({ error: "share_not_found" }, { status: 404 });
  }
  if (!share.password) {
    return NextResponse.json({ error: "no_password" }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as { password?: string } | null;
  const ok = await verifyPassword(String(body?.password ?? ""), share.password);
  if (!ok) {
    return NextResponse.json({ error: "invalid_password" }, { status: 403 });
  }

  // 无状态解锁证明：cookie 值为 sha256(token:shareId:secret)
  const proof = await sha256Hex(`${params.token}:${share.id}:${e.AUTH_SECRET}`);
  const res = NextResponse.json({ unlocked: true });
  res.cookies.set("share_unlock", proof, {
    httpOnly: true,
    sameSite: "lax",
    secure: true,
    maxAge: 3600,
    path: `/s/${params.token}`,
  });
  return res;
}