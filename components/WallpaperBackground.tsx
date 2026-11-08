"use client";

import { useWallpaper } from "@/lib/wallpaper";

/**
 * 全局壁纸背景层：fixed 定位，z-index: -1（位于 body 背景之上、所有内容之下）。
 * 当 html[data-wallpaper] 存在时，globals.css 会让 body 背景透明，壁纸透出。
 *
 * 适配策略：background-size: cover + center —— 任意比例图片都等比缩放铺满屏幕，
 * 绝不拉伸变形；超出部分裁剪。
 *
 * 遮罩层：浅色模式盖白灰（压暗花哨壁纸、保住深色文字的对比度），
 * 暗色模式盖深黑（保证浅色文字与毛玻璃卡片可读）。
 * 不透明度由设置页滑块控制，写入 --wp-opacity（0–1），见 app/globals.css 的 .wp-mask。
 */
export function WallpaperBackground() {
  const { url } = useWallpaper();

  if (!url) return null;

  return (
    <div
      className="fixed inset-0 z-[-1] bg-cover bg-center bg-no-repeat transition-opacity duration-500"
      style={{ backgroundImage: `url(${url})` }}
      aria-hidden="true"
    >
      <div className="wp-mask absolute inset-0" />
    </div>
  );
}
