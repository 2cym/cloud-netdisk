export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNull, like, or } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";

async function resolveEnvAndUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) return { e, userId: null as string | null };
  return { e, userId: session.user.id };
}

// 按 type 拼 mime 过滤条件；未知类型返回 null（忽略）
function typeCondition(type: string) {
  switch (type) {
    case "image":
      return like(files.mime, "image/%");
    case "video":
      return like(files.mime, "video/%");
    case "audio":
      return like(files.mime, "audio/%");
    case "document":
      return or(
        like(files.mime, "application/pdf"),
        like(files.mime, "text/%"),
        like(files.mime, "application/msword"),
        like(files.mime, "application/vnd.ms-excel"),
        like(files.mime, "application/vnd.openxmlformats-officedocument%"),
      );
    case "archive":
      return or(
        like(files.mime, "application/zip"),
        like(files.mime, "application/x-rar-compressed"),
        like(files.mime, "application/x-tar"),
        like(files.mime, "application/x-7z-compressed"),
        like(files.mime, "application/gzip"),
      );
    default:
      return null;
  }
}

export async function GET(req: Request) {
  const { e, userId } = await resolveEnvAndUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const parentId = url.searchParams.get("parentId") || null;
  const q = (url.searchParams.get("q") || "").trim();
  const type = url.searchParams.get("type") || "";

  const db = getDb(e);

  // 动态拼接条件：userId + isDeleted=false 恒有；q/type/parentId 按需加入
  const conditions = [
    eq(files.userId, userId),
    eq(files.isDeleted, false),
  ];
  if (parentId) {
    conditions.push(eq(files.parentId, parentId));
  } else if (!q && !type) {
    // 无搜索无分类时，只看根目录
    conditions.push(isNull(files.parentId));
  }
  if (q) conditions.push(like(files.name, `%${q}%`));
  const tc = type ? typeCondition(type) : null;
  if (tc) conditions.push(tc);

  const rows = await db
    .select()
    .from(files)
    .where(and(...conditions))
    .all();

  return NextResponse.json({
    files: rows.map((r) => ({
      ...r,
      createdAt: r.createdAt?.toISOString() ?? r.createdAt,
      updatedAt: r.updatedAt?.toISOString() ?? r.updatedAt,
    })),
  });
}

export async function POST(req: Request) {
  const { e, userId } = await resolveEnvAndUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as {
    name?: string;
    parentId?: string | null;
    isFolder?: boolean;
  } | null;
  if (!body?.name) {
    return NextResponse.json({ error: "name_required" }, { status: 400 });
  }
  const db = getDb(e);
  const id = crypto.randomUUID();
  const now = new Date();
  await db.insert(files).values({
    id,
    userId,
    parentId: body.parentId ?? null,
    name: body.name,
    isFolder: Boolean(body.isFolder),
    size: 0,
    createdAt: now,
    updatedAt: now,
  });
  return NextResponse.json({ id }, { status: 201 });
}