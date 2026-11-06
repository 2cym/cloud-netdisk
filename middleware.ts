import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createAuth } from "@/lib/auth";
import type { Env } from "@/lib/db";

const PROTECTED = ["/drive", "/admin", "/settings"];

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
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
  matcher: ["/drive/:path*", "/admin/:path*", "/settings/:path*"],
};
