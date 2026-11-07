export const runtime = "nodejs";

import { NextResponse } from "next/server";

/**
 * 极简随机壁纸源：精选 Unsplash 高清摄影（images.unsplash.com 直连 CDN，
 * 免鉴权、允许外链，URL 带 auto=format 压缩参数）。
 * 直接返回最终图片地址，无需跟随重定向，零回源延迟、永不超时。
 * 风格统一为：极简 / 暗色 / 自然纹理，契合毛玻璃 UI。
 */
const CURATED = [
  // 雾中山脊（极简灰调）
  "photo-1470071459604-3b5ec3a7fe05",
  // 雪顶山峰暗调
  "photo-1519681393784-d120267933ba",
  // 湖面群山
  "photo-1497436072909-60f360e1d4b1",
  // 海浪单色
  "photo-1518837695005-2083093ee35b",
  // 雾中森林
  "photo-1476365518243-f738bf58443d",
  // 极简海滩
  "photo-1505142468610-359e7d316be0",
  // 暗色沙丘纹理
  "photo-1509316785289-025f5b846b35",
  // 夜空银河
  "photo-1419242902214-272b3f66ee7a",
  // 抽象岩石纹理
  "photo-1517840901100-8179e982acb7",
  // 清晨湖面薄雾
  "photo-1439066615861-d1af74d74000",
];

export async function GET() {
  const id = CURATED[Math.floor(Math.random() * CURATED.length)];
  return NextResponse.json({
    url: `https://images.unsplash.com/${id}?auto=format&fit=crop&w=1920&q=80`,
    copyright: "Minimal photography · Unsplash",
  });
}
