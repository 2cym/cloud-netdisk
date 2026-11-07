export const runtime = "nodejs";

import { NextResponse } from "next/server";

/**
 * Picsum 摄影壁纸源：直接拼带随机种子的 URL，无需回源请求，
 * 因此永远不会超时；浏览器直连 picsum.photos（支持外链）。
 */
export async function GET() {
  const seed = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  return NextResponse.json({
    url: `https://picsum.photos/seed/${seed}/1920/1080`,
    copyright: "Photos from Picsum (Unsplash community)",
  });
}
