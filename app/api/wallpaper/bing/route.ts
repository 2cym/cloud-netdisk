export const runtime = "nodejs";

import { NextRequest, NextResponse } from "next/server";

/**
 * 代理必应每日壁纸 API。
 *
 * 国内网络下浏览器直连 www.bing.com 的图片地址会被阻断，因此返回的 url
 * 走本站图片代理 /api/wallpaper/proxy（见该路由的 host 白名单）。
 * 必应不可达（超时/非 200/无图）时返回本地默认壁纸，保证壁纸永不空白。
 */
const DEFAULT_WALLPAPER = "/wallpapers/default.svg";

export async function GET(req: NextRequest) {
  try {
    const res = await fetch(
      "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN",
      {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(6000),
      },
    );
    if (!res.ok) throw new Error("bing_unavailable");
    const data = (await res.json()) as {
      images?: { url?: string; copyright?: string }[];
    };
    const path = data?.images?.[0]?.url;
    if (!path) throw new Error("no_image");

    const bingUrl = `https://www.bing.com${path}`;
    const proxied = `${req.nextUrl.origin}/api/wallpaper/proxy?u=${encodeURIComponent(bingUrl)}`;
    return NextResponse.json({
      url: proxied,
      copyright: data?.images?.[0]?.copyright ?? "",
    });
  } catch {
    // 错误兜底：必应挂了返回本地默认壁纸（200，客户端无需特殊处理）
    return NextResponse.json({
      url: DEFAULT_WALLPAPER,
      copyright: "",
      fallback: true,
    });
  }
}
