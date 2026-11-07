"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

export type WallpaperMode = "none" | "bing" | "custom" | "random";

type WallpaperCtx = {
  mode: WallpaperMode;
  url: string | null;
  uploading: boolean;
  bingLoading: boolean;
  bingError: string | null;
  randomLoading: boolean;
  randomError: string | null;
  setMode: (m: WallpaperMode) => void;
  setCustomUrl: (url: string) => void;
  refreshBing: () => Promise<void>;
  refreshRandom: () => Promise<void>;
  uploadCustom: (file: File) => Promise<void>;
};

const Ctx = createContext<WallpaperCtx | null>(null);

const MODE_KEY = "cloud:wallpaper:mode";
const CUSTOM_KEY = "cloud:wallpaper:customUrl";
const BING_KEY = "cloud:wallpaper:bingUrl:v2";
const BING_DATE_KEY = "cloud:wallpaper:bingDate";
const RANDOM_KEY = "cloud:wallpaper:randomUrl";

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<WallpaperMode>("none");
  const [bingUrl, setBingUrl] = useState<string | null>(null);
  const [customUrl, setCustomUrlState] = useState<string | null>(null);
  const [randomUrl, setRandomUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [bingLoading, setBingLoading] = useState(false);
  const [bingError, setBingError] = useState<string | null>(null);
  const [randomLoading, setRandomLoading] = useState(false);
  const [randomError, setRandomError] = useState<string | null>(null);

  // 首次挂载：从 localStorage 恢复
  useEffect(() => {
    const m = (localStorage.getItem(MODE_KEY) || "none") as WallpaperMode;
    setModeState(m);
    setCustomUrlState(localStorage.getItem(CUSTOM_KEY));
    setRandomUrl(localStorage.getItem(RANDOM_KEY));

    // Bing 缓存：同一天内复用
    const today = new Date().toDateString();
    const cachedDate = localStorage.getItem(BING_DATE_KEY);
    const cachedUrl = localStorage.getItem(BING_KEY);
    if (cachedDate === today && cachedUrl) {
      setBingUrl(cachedUrl);
    }
  }, []);

  const refreshBing = useCallback(async () => {
    setBingLoading(true);
    setBingError(null);
    try {
      const res = await fetch("/api/wallpaper/bing", { cache: "no-store" });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const data = (await res.json()) as { url?: string };
      if (!data?.url) throw new Error("no_image");
      setBingUrl(data.url);
      localStorage.setItem(BING_KEY, data.url);
      localStorage.setItem(BING_DATE_KEY, new Date().toDateString());
    } catch {
      setBingError("必应壁纸拉取失败，请重试或改用自定义上传");
    } finally {
      setBingLoading(false);
    }
  }, []);

  const refreshRandom = useCallback(async () => {
    setRandomLoading(true);
    setRandomError(null);
    try {
      const res = await fetch("/api/wallpaper/random", { cache: "no-store" });
      if (!res.ok) throw new Error(`http_${res.status}`);
      const data = (await res.json()) as { url?: string };
      if (!data?.url) throw new Error("no_image");
      setRandomUrl(data.url);
      localStorage.setItem(RANDOM_KEY, data.url);
    } catch {
      setRandomError("随机壁纸拉取失败，请重试");
    } finally {
      setRandomLoading(false);
    }
  }, []);

  // mode=bing 且无缓存 URL 时自动拉取
  useEffect(() => {
    if (mode === "bing" && !bingUrl) {
      void refreshBing();
    }
  }, [mode, bingUrl, refreshBing]);

  // mode=random 时自动拉取（首次或缓存为空）
  useEffect(() => {
    if (mode === "random" && !randomUrl) {
      void refreshRandom();
    }
  }, [mode, randomUrl, refreshRandom]);

  // 同步 data-wallpaper 到 <html>，CSS 据此切换 body 背景透明
  const resolvedUrl =
    mode === "bing"
      ? bingUrl
      : mode === "custom"
        ? customUrl
        : mode === "random"
          ? randomUrl
          : null;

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
      value={{
        mode,
        url: resolvedUrl,
        uploading,
        bingLoading,
        bingError,
        randomLoading,
        randomError,
        setMode,
        setCustomUrl,
        refreshBing,
        refreshRandom,
        uploadCustom,
      }}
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