export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq, sum } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";


export async function GET() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const row = await db
    .select({ total: sum(files.size) })
    .from(files)
    .where(eq(files.userId, session.user.id))
    .get();

  const totalBytes = Number(row?.total ?? 0);
  return NextResponse.json({ usedBytes: totalBytes });
}