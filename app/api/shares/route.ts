import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { hashPassword } from "@/lib/crypto";
import { isMainAdmin } from "@/lib/roles";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";

export const runtime = "nodejs";

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return {
    e,
    userId: session?.user?.id ?? null,
    email: session?.user?.email ?? null,
  };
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
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as {
    fileId?: string;
    password?: string;
    customToken?: string;
  } | null;
  if (!body?.fileId) {
    return NextResponse.json({ error: "fileId_required" }, { status: 400 });
  }

  // 自定义短链接：仅主管理员可用，后端严格校验，防越权
  let customToken: string | undefined;
  if (body.customToken && String(body.customToken).trim()) {
    if (!isMainAdmin(email)) {
      return NextResponse.json({ error: "custom_token_forbidden" }, { status: 403 });
    }
    const t = String(body.customToken).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(t)) {
      return NextResponse.json({ error: "invalid_token_format" }, { status: 400 });
    }
    customToken = t;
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

  let token = customToken ?? genToken();
  // 碰撞重试（自定义短链被占用则直接 409）
  for (let i = 0; i < 5; i++) {
    const dup = await db
      .select({ id: shares.id })
      .from(shares)
      .where(eq(shares.token, token))
      .get();
    if (!dup) break;
    if (customToken) {
      return NextResponse.json({ error: "token_taken" }, { status: 409 });
    }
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

  await writeAuditLog(e, { id: userId, email }, AUDIT_ACTIONS.shareCreate, file.id, {
    token,
    fileName: file.name,
    hasPassword: passwordHash != null,
    custom: Boolean(customToken),
  });

  return NextResponse.json({ token, url: `/s/${token}` }, { status: 201 });
}