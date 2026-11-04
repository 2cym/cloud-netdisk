import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { hashPassword } from "@/lib/crypto";

export const runtime = "nodejs";

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return { e, userId: session?.user?.id ?? null };
}

function genToken() {
  // 6 位 base36 随机，避免歧义字符
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  const rand = crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) out += chars[rand[i] % chars.length];
  return out;
}

export async function GET() {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const rows = await db
    .select({
      id: shares.id,
      token: shares.token,
      hasPassword: shares.password,
      expiresAt: shares.expiresAt,
      createdAt: shares.createdAt,
      fileId: shares.fileId,
      fileName: files.name,
      fileSize: files.size,
      downloadCount: shares.downloadCount,
    })
    .from(shares)
    .innerJoin(files, eq(shares.fileId, files.id))
    .where(eq(shares.userId, userId))
    .orderBy(desc(shares.createdAt))
    .all();

  return NextResponse.json({
    shares: rows.map((r) => ({
      id: r.id,
      token: r.token,
      hasPassword: r.hasPassword != null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      createdAt: r.createdAt?.toISOString() ?? null,
      fileId: r.fileId,
      fileName: r.fileName,
      fileSize: r.fileSize,
      downloadCount: r.downloadCount ?? 0,
    })),
  });
}

export async function POST(req: Request) {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as {
    fileId?: string;
    password?: string;
  } | null;
  if (!body?.fileId) {
    return NextResponse.json({ error: "fileId_required" }, { status: 400 });
  }

  const db = getDb(e);
  const file = await db
    .select()
    .from(files)
    .where(and(eq(files.id, body.fileId), eq(files.userId, userId)))
    .get();
  if (!file || file.isDeleted) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (file.isFolder) {
    return NextResponse.json({ error: "folder_not_shareable" }, { status: 400 });
  }

  // 已有分享则复用
  const existing = await db
    .select()
    .from(shares)
    .where(and(eq(shares.fileId, file.id), eq(shares.userId, userId)))
    .get();
  if (existing) {
    return NextResponse.json({
      token: existing.token,
      url: `/s/${existing.token}`,
    });
  }

  let token = genToken();
  // 碰撞重试
  for (let i = 0; i < 5; i++) {
    const dup = await db
      .select({ id: shares.id })
      .from(shares)
      .where(eq(shares.token, token))
      .get();
    if (!dup) break;
    token = genToken();
  }

  const passwordHash =
    body.password && String(body.password).length > 0
      ? await hashPassword(String(body.password))
      : null;

  const now = new Date();
  await db.insert(shares).values({
    fileId: file.id,
    userId,
    token,
    password: passwordHash,
    createdAt: now,
  });

  return NextResponse.json({ token, url: `/s/${token}` }, { status: 201 });
}