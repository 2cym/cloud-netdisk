import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { verifyPassword } from "@/lib/crypto";
import { shareUnlockCookieName, shareUnlockProof } from "@/lib/share-cookie";
import {
  isShareExpired,
  isShareLimitReached,
  remainingDownloads,
} from "@/lib/share-limits";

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
  // 下载次数上限：与过期同义（链接已不可用），用 410 而不是 403
  if (isShareLimitReached(share)) {
    return NextResponse.json({ error: "share_limit_reached" }, { status: 410 });
  }

  return NextResponse.json({
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    requiresPassword: share.password != null,
    expiresAt: share.expiresAt?.toISOString() ?? null,
    maxDownloads: share.maxDownloads ?? null,
    remainingDownloads: remainingDownloads(share),
    downloadCount: share.downloadCount ?? 0,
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
  if (share.expiresAt && share.expiresAt.getTime() < Date.now()) {
    return NextResponse.json({ error: "share_expired" }, { status: 410 });
  }
  if (isShareLimitReached(share)) {
    return NextResponse.json({ error: "share_limit_reached" }, { status: 410 });
  }

  const body = (await req.json().catch(() => null)) as { password?: string } | null;
  const ok = await verifyPassword(String(body?.password ?? ""), share.password);
  if (!ok) {
    return NextResponse.json({ error: "invalid_password" }, { status: 403 });
  }

  // 无状态解锁证明：cookie 值为 sha256(token:shareId:secret)
  const proof = await shareUnlockProof(
    params.token,
    share.id,
    e.AUTH_SECRET,
  );
  const res = NextResponse.json({ unlocked: true });
  res.cookies.set(shareUnlockCookieName(params.token), proof, {
    httpOnly: true,
    sameSite: "lax",
    // path 必须为 "/"：下载走 /api/s/<token>/download，窄 path 会导致 cookie 不被携带
    path: "/",
    secure: process.env.NODE_ENV === "production",
    maxAge: 3600,
  });
  return res;
}