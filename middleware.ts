import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createAuth } from "@/lib/auth";
import type { Env } from "@/lib/db";
import { handleWebDAV } from "@/lib/webdav/handler";

const PROTECTED = ["/drive", "/admin", "/settings"];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  /*
   * WebDAV 必须在 middleware 层处理：
   * Next.js App Router 的 route handler 只放行 7 个标准 HTTP 方法，
   * PROPFIND / MKCOL / MOVE 会被判定为非法方法直接 400，无法在 route.ts 中实现。
   */
  if (pathname === "/api/webdav" || pathname.startsWith("/api/webdav/")) {
    const { env } = getCloudflareContext();
    return handleWebDAV(req, env as unknown as Env);
  }

  // 鉴权只做"是否登录"，角色校验在 app/admin/layout.tsx 与各 API 内完成
  if (!PROTECTED.some((p) => pathname.startsWith(p))) {
    return NextResponse.next();
  }

  const { env } = getCloudflareContext();
  const { auth } = createAuth(env as unknown as Env);
  const session = await auth();

  if (!session?.user) {
    const url = req.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    url.searchParams.set("callbackUrl", pathname);
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    "/drive/:path*",
    "/admin/:path*",
    "/settings/:path*",
    "/api/webdav/:path*",
    "/api/webdav",
  ],
};
