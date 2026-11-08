import { eq } from "drizzle-orm";
import { users } from "@/drizzle/schema";
import { getDb, type Env } from "@/lib/db";
import { verifyPassword } from "@/lib/crypto";

export type DavUser = { id: string; email: string };

/** 401 响应：必须带 WWW-Authenticate，Windows 才会弹出凭据框并重试 */
export function unauthorized(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Basic realm="WebDAV", charset="UTF-8"',
      "Cache-Control": "no-store",
    },
  });
}

function decodeBasic(header: string): { email: string; password: string } | null {
  const m = /^Basic\s+(.+)$/i.exec(header.trim());
  if (!m) return null;

  let decoded: string;
  try {
    const bin = atob(m[1].trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return null;
  }

  const idx = decoded.indexOf(":");
  if (idx < 0) return null;
  const email = decoded.slice(0, idx).trim();
  const password = decoded.slice(idx + 1);
  if (!email || !password) return null;
  return { email, password };
}

/**
 * WebDAV 专用鉴权：Basic base64(email:password)。
 * 复用注册时的 PBKDF2 哈希校验（Web Crypto，边缘运行时可用）。
 */
export async function authenticateDav(
  req: Request,
  env: Env,
): Promise<DavUser | null> {
  const header = req.headers.get("authorization");
  if (!header) return null;

  const creds = decodeBasic(header);
  if (!creds) return null;

  const db = getDb(env);
  const row = await db
    .select({
      id: users.id,
      email: users.email,
      passwordHash: users.passwordHash,
      isBanned: users.isBanned,
    })
    .from(users)
    .where(eq(users.email, creds.email))
    .get();

  if (!row || !row.passwordHash || row.isBanned) return null;

  const ok = await verifyPassword(creds.password, row.passwordHash);
  if (!ok) return null;

  return { id: row.id, email: row.email };
}
