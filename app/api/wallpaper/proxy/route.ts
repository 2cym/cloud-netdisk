export const runtime = "nodejs";

import { NextRequest, NextResponse } from "next/server";

/**
 * 壁纸图片代理：仅允许 www.bing.com 的地址（防开放代理被滥用），
 * 流式回源并缓存 24 小时，解决国内网络无法直连必应图片的问题。
 */
export async function GET(req: NextRequest) {
  const u = req.nextUrl.searchParams.get("u");
  if (!u) {
    return NextResponse.json({ error: "missing_url" }, { status: 400 });
  }

  let target: URL;
  try {
    target = new URL(u);
  } catch {
    return NextResponse.json({ error: "invalid_url" }, { status: 400 });
  }
  if (target.protocol !== "https:" || target.host !== "www.bing.com") {
    return NextResponse.json({ error: "forbidden_host" }, { status: 403 });
  }

  try {
    const upstream = await fetch(target.toString(), {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok || !upstream.body) {
      return NextResponse.json({ error: "upstream_failed" }, { status: 502 });
    }
    return new Response(upstream.body, {
      headers: {
        "Content-Type":
          upstream.headers.get("Content-Type") ?? "image/jpeg",
        "Cache-Control": "public, max-age=86400",
      },
    });
  } catch {
    return NextResponse.json({ error: "upstream_timeout" }, { status: 502 });
  }
}
