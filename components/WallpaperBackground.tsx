"use client";

import { useWallpaper } from "@/lib/wallpaper";

/**
 * 全局壁纸背景层：fixed 定位，z-index: -1（位于 body 背景之上、所有内容之下）。
 * 当 html[data-wallpaper] 存在时，globals.css 会让 body 背景透明，壁纸透出。
 * 叠加半透明遮罩保证文字可读性。
 */
export function WallpaperBackground() {
  const { url } = useWallpaper();

  if (!url) return null;

  return (
    <div
      className="fixed inset-0 z-[-1] bg-cover bg-center bg-fixed transition-opacity duration-500"
      style={{ backgroundImage: `url(${url})` }}
      aria-hidden="true"
    >
      <div className="absolute inset-0 bg-black/20 dark:bg-black/40" />
    </div>
  );
}
