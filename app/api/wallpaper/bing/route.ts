export const runtime = "nodejs";

import { NextResponse } from "next/server";

/**
 * 代理必应每日壁纸 API。
 * 必应的 HPImageArchive 返回 JSON，images[0].url 是相对路径（/th?id=...），
 * 拼上 https://www.bing.com 即可直接作为 CSS background-image URL（浏览器无 CORS 限制）。
 */
export async function GET() {
  try {
    const res = await fetch(
      "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN",
      { headers: { "User-Agent": "Mozilla/5.0" } },
    );
    if (!res.ok) {
      return NextResponse.json({ error: "bing_unavailable" }, { status: 502 });
    }
    const data = (await res.json()) as {
      images?: { url?: string; copyright?: string }[];
    };
    const path = data?.images?.[0]?.url;
    if (!path) {
      return NextResponse.json({ error: "no_image" }, { status: 502 });
    }
    return NextResponse.json({
      url: `https://www.bing.com${path}`,
      copyright: data?.images?.[0]?.copyright ?? "",
    });
  } catch {
    return NextResponse.json({ error: "bing_unavailable" }, { status: 502 });
  }
}
