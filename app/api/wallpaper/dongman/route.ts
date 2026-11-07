export const runtime = "nodejs";

import { NextResponse } from "next/server";

/**
 * 二次元壁纸源（dmoe）：先探测可达性（GET + redirect:manual 看 302），
 * 不可达时回退本地默认壁纸，保证壁纸永不空白。
 */
const DMOE = "https://www.dmoe.cc/random.php";
const DEFAULT_WALLPAPER = "/wallpapers/default.svg";

export async function GET() {
  try {
    const probe = await fetch(DMOE, {
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
    });
    // 302/303/307/308 均说明源可达（真实图片在重定向目标上）
    if (probe.status < 300 || probe.status >= 400) {
      throw new Error("source_unavailable");
    }
    return NextResponse.json({
      url: `${DMOE}?t=${Date.now()}`,
      copyright: "二次元壁纸 · dmoe.cc",
    });
  } catch {
    return NextResponse.json({
      url: DEFAULT_WALLPAPER,
      copyright: "",
      fallback: true,
    });
  }
}
