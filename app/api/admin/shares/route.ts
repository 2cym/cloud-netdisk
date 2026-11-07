import { NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { files, shares, users } from "@/drizzle/schema";
import { requirePermission } from "@/lib/authz";

export const runtime = "nodejs";

export async function GET() {
  const authz = await requirePermission("manage_shares");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const rows = await db
    .select({
      id: shares.id,
      token: shares.token,
      hasPassword: shares.password,
      expiresAt: shares.expiresAt,
      createdAt: shares.createdAt,
      downloadCount: shares.downloadCount,
      fileName: files.name,
      fileSize: files.size,
      ownerEmail: users.email,
    })
    .from(shares)
    .innerJoin(files, eq(shares.fileId, files.id))
    .innerJoin(users, eq(shares.userId, users.id))
    .orderBy(desc(shares.createdAt))
    .all();

  return NextResponse.json({
    shares: rows.map((r) => ({
      id: r.id,
      token: r.token,
      hasPassword: r.hasPassword != null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      createdAt: r.createdAt?.toISOString() ?? null,
      downloadCount: r.downloadCount ?? 0,
      fileName: r.fileName,
      fileSize: r.fileSize,
      ownerEmail: r.ownerEmail,
    })),
  });
}