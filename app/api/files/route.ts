export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNull } from "drizzle-orm";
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

export async function GET(req: Request) {
  const { e, userId } = await resolveEnvAndUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(req.url);
  const parentId = url.searchParams.get("parentId") || null;
  const db = getDb(e);
  const rows = await db
    .select()
    .from(files)
    .where(
      parentId
        ? and(
            eq(files.userId, userId),
            eq(files.parentId, parentId),
            eq(files.isDeleted, false),
          )
        : and(
            eq(files.userId, userId),
            isNull(files.parentId),
            eq(files.isDeleted, false),
          ),
    )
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
