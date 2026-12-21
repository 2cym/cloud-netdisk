"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

/**
 * 全局外观可调项（持久化到 localStorage，并写入 <html> 的 CSS 变量）：
 * - wallpaperOpacity：壁纸遮罩层不透明度 0–100（默认 30），CSS 变量为 0–1 的 --wp-opacity
 */

const WP_KEY = "cloud:wp-opacity";

const DEFAULT_WALLPAPER_OPACITY = 30;

function clamp(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

type AppearanceCtx = {
  wallpaperOpacity: number;
  setWallpaperOpacity: (v: number) => void;
  resetAppearance: () => void;
};

const AppearanceContext = createContext<AppearanceCtx | null>(null);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [wallpaperOpacity, setWpState] = useState(DEFAULT_WALLPAPER_OPACITY);

  // 首帧从 localStorage 读取（SSR 期间保持默认值，避免水合不一致）
  useEffect(() => {
    try {
      const wp = window.localStorage.getItem(WP_KEY);
      if (wp !== null) setWpState(clamp(Number(wp)));
    } catch {
      // 隐私模式下 localStorage 可能不可用，保持默认值
    }
  }, []);

  // 任何变化都同步到根节点 CSS 变量
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--wp-opacity", String(wallpaperOpacity / 100));
  }, [wallpaperOpacity]);

  const setWallpaperOpacity = useCallback((v: number) => {
    const n = clamp(v);
    setWpState(n);
    try {
      window.localStorage.setItem(WP_KEY, String(n));
    } catch {}
  }, []);

  const resetAppearance = useCallback(() => {
    setWpState(DEFAULT_WALLPAPER_OPACITY);
    try {
      window.localStorage.removeItem(WP_KEY);
    } catch {}
  }, []);

  return (
    <AppearanceContext.Provider
      value={{
        wallpaperOpacity,
        setWallpaperOpacity,
        resetAppearance,
      }}
    >
      {children}
    </AppearanceContext.Provider>
  );
}

export function useAppearance(): AppearanceCtx {
  const ctx = useContext(AppearanceContext);
  if (!ctx) throw new Error("useAppearance must be used within AppearanceProvider");
  return ctx;
}

export { DEFAULT_WALLPAPER_OPACITY };
