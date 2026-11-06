"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export type WallpaperMode = "none" | "bing" | "custom";

type WallpaperCtx = {
  mode: WallpaperMode;
  url: string | null;
  uploading: boolean;
  setMode: (m: WallpaperMode) => void;
  setCustomUrl: (url: string) => void;
  refreshBing: () => Promise<void>;
  uploadCustom: (file: File) => Promise<void>;
};

const Ctx = createContext<WallpaperCtx | null>(null);

const MODE_KEY = "cloud:wallpaper:mode";
const CUSTOM_KEY = "cloud:wallpaper:customUrl";
const BING_KEY = "cloud:wallpaper:bingUrl";
const BING_DATE_KEY = "cloud:wallpaper:bingDate";

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<WallpaperMode>("none");
  const [bingUrl, setBingUrl] = useState<string | null>(null);
  const [customUrl, setCustomUrlState] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  // 首次挂载：从 localStorage 恢复
  useEffect(() => {
    const m = (localStorage.getItem(MODE_KEY) || "none") as WallpaperMode;
    setModeState(m);
    setCustomUrlState(localStorage.getItem(CUSTOM_KEY));

    // Bing 缓存：同一天内复用，避免每次刷新都请求必应
    const today = new Date().toDateString();
    const cachedDate = localStorage.getItem(BING_DATE_KEY);
    const cachedUrl = localStorage.getItem(BING_KEY);
    if (cachedDate === today && cachedUrl) {
      setBingUrl(cachedUrl);
    }
  }, []);

  const refreshBing = useCallback(async () => {
    try {
      const res = await fetch("/api/wallpaper/bing", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { url?: string };
      if (data?.url) {
        setBingUrl(data.url);
        localStorage.setItem(BING_KEY, data.url);
        localStorage.setItem(BING_DATE_KEY, new Date().toDateString());
      }
    } catch {
      // 静默失败，不影响页面使用
    }
  }, []);

  // mode=bing 且无缓存 URL 时自动拉取
  useEffect(() => {
    if (mode === "bing" && !bingUrl) {
      void refreshBing();
    }
  }, [mode, bingUrl, refreshBing]);

  // 同步 data-wallpaper 到 <html>，CSS 据此切换 body 背景透明
  const resolvedUrl =
    mode === "bing" ? bingUrl : mode === "custom" ? customUrl : null;

  useEffect(() => {
    if (mode !== "none" && resolvedUrl) {
      document.documentElement.dataset.wallpaper = "";
    } else {
      delete document.documentElement.dataset.wallpaper;
    }
  }, [mode, resolvedUrl]);

  const setMode = useCallback((m: WallpaperMode) => {
    setModeState(m);
    localStorage.setItem(MODE_KEY, m);
  }, []);

  const setCustomUrl = useCallback((url: string) => {
    setCustomUrlState(url);
    localStorage.setItem(CUSTOM_KEY, url);
  }, []);

  const uploadCustom = useCallback(async (file: File) => {
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await fetch("/api/wallpaper/upload", { method: "POST", body: fd });
      const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!res.ok || !data?.url) {
        throw new Error(data?.error || "upload_failed");
      }
      setCustomUrl(data.url);
      setModeState("custom");
      localStorage.setItem(CUSTOM_KEY, data.url);
      localStorage.setItem(MODE_KEY, "custom");
    } finally {
      setUploading(false);
    }
  }, []);

  return (
    <Ctx.Provider
      value={{ mode, url: resolvedUrl, uploading, setMode, setCustomUrl, refreshBing, uploadCustom }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useWallpaper(): WallpaperCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useWallpaper must be used within WallpaperProvider");
  return ctx;
}
