export const runtime = "nodejs";
import { NextResponse } from "next/server";

// 随机壁纸源：dujin 图库，302 重定向到真实图片地址
const SOURCE = "https://api.dujin.org/pic/";

// 兜底：必应每日壁纸
const BING_FALLBACK =
  "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN";

async function fetchBingFallback(): Promise<string | null> {
  try {
    const res = await fetch(BING_FALLBACK, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const data = (await res.json()) as { images?: { url?: string }[] };
    const path = data?.images?.[0]?.url;
    if (!path) return null;
    return `https://www.bing.com${path}`;
  } catch {
    return null;
  }
}

export async function GET() {
  try {
    // 跟随重定向：dujin 返回 302 指向真实图片
    const res = await fetch(SOURCE, {
      redirect: "follow",
      headers: { "User-Agent": "Mozilla/5.0" },
    });
    if (!res.ok) throw new Error(`http_${res.status}`);
    const finalUrl = res.url;
    if (!finalUrl || finalUrl.includes("api.dujin.org/pic/")) {
      throw new Error("no_redirect");
    }
    return NextResponse.json({ url: finalUrl });
  } catch {
    // 兜底：必应每日壁纸
    const fallback = await fetchBingFallback();
    if (fallback) {
      return NextResponse.json({ url: fallback, fallback: true });
    }
    return NextResponse.json({ error: "wallpaper_unavailable" }, { status: 502 });
  }
}