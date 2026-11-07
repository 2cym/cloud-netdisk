"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { useSession } from "next-auth/react";
import { isMainAdmin } from "@/lib/roles";
import { parsePermissions } from "@/lib/permissions";

export type WallpaperMode =
  | "none"
  | "gallery"
  | "bing"
  | "random"
  | "picsum"
  | "dongman"
  | "custom";

export type RemoteSource = {
  id: Exclude<WallpaperMode, "none" | "custom">;
  label: string;
  desc: string;
  /** 每日源按天缓存；随机源仅在无缓存时自动拉取 */
  daily: boolean;
  /** 设置页提供"换一张"按钮 */
  refreshable: boolean;
};

/** 远程壁纸源注册表：新增源只需在此加一项 + 对应 /api/wallpaper/<id> 路由 */
export const REMOTE_SOURCES: RemoteSource[] = [
  {
    id: "bing",
    label: "必应每日",
    desc: "必应每日壁纸，国内经本站代理加载",
    daily: true,
    refreshable: false,
  },
  {
    id: "random",
    label: "极简随机",
    desc: "精选极简高清摄影，可随时换一张",
    daily: false,
    refreshable: true,
  },
  {
    id: "picsum",
    label: "Picsum 摄影",
    desc: "Picsum 摄影作品，可随时换一张",
    daily: false,
    refreshable: true,
  },
  {
    id: "dongman",
    label: "二次元",
    desc: "动漫壁纸源，可随时换一张",
    daily: false,
    refreshable: true,
  },
];

export function isRemoteMode(m: WallpaperMode): m is RemoteSource["id"] {
  return REMOTE_SOURCES.some((s) => s.id === m);
}

export function sourceOf(id: RemoteSource["id"]): RemoteSource {
  return REMOTE_SOURCES.find((s) => s.id === id)!;
}

type WallpaperCtx = {
  mode: WallpaperMode;
  url: string | null;
  uploading: boolean;
  /** 当前远程源的拉取状态（设置页卡片转圈/错误提示用） */
  loading: boolean;
  error: string | null;
  setMode: (m: WallpaperMode) => void;
  setCustomUrl: (url: string) => void;
  /** 选中内置图库的某张本地壁纸并立即应用 */
  setGallery: (path: string) => void;
  /** 重新拉取当前远程源（daily 源一般不用，refreshable 源"换一张"） */
  refresh: (target?: WallpaperMode) => Promise<void>;
  uploadCustom: (file: File) => Promise<void>;
};

const Ctx = createContext<WallpaperCtx | null>(null);

const MODE_KEY = "cloud:wallpaper:mode";
const CUSTOM_KEY = "cloud:wallpaper:customUrl";
const URLS_KEY = "cloud:wallpaper:v3:urls";
const DATE_KEY = "cloud:wallpaper:v3:date";
// 旧版缓存键（一次性迁移）
const LEGACY_BING_KEY = "cloud:wallpaper:bingUrl:v2";
const LEGACY_BING_DATE_KEY = "cloud:wallpaper:bingDate";
const LEGACY_RANDOM_KEY = "cloud:wallpaper:randomUrl";

const MODES: WallpaperMode[] = [
  "none",
  "gallery",
  "bing",
  "random",
  "picsum",
  "dongman",
  "custom",
];

function readStoredMode(): WallpaperMode {
  if (typeof window === "undefined") return "none";
  const raw = window.localStorage.getItem(MODE_KEY);
  return raw && MODES.includes(raw as WallpaperMode) ? (raw as WallpaperMode) : "none";
}

/** 读取 v3 缓存；不存在时从旧版键迁移一次 */
function readStoredUrls(): Record<string, string> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(URLS_KEY);
    if (raw) return JSON.parse(raw) as Record<string, string>;
  } catch {
    /* ignore */
  }
  const migrated: Record<string, string> = {};
  const legacyBing = window.localStorage.getItem(LEGACY_BING_KEY);
  if (
    legacyBing &&
    window.localStorage.getItem(LEGACY_BING_DATE_KEY) === new Date().toDateString()
  ) {
    migrated.bing = legacyBing;
  }
  const legacyRandom = window.localStorage.getItem(LEGACY_RANDOM_KEY);
  if (legacyRandom) migrated.random = legacyRandom;
  if (Object.keys(migrated).length > 0) {
    window.localStorage.setItem(URLS_KEY, JSON.stringify(migrated));
  }
  return migrated;
}

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const { data: session, status: sessionStatus } = useSession();
  const [mode, setModeState] = useState<WallpaperMode>("none");
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [customUrl, setCustomUrlState] = useState<string | null>(null);
  const [dateCache, setDateCache] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 首次挂载：恢复 mode / 各源 URL / 自定义图
  useEffect(() => {
    setModeState(readStoredMode());
    setUrls(readStoredUrls());
    setCustomUrlState(localStorage.getItem(CUSTOM_KEY));
    setDateCache(localStorage.getItem(DATE_KEY));
  }, []);

  const persistUrls = (next: Record<string, string>) => {
    setUrls(next);
    localStorage.setItem(URLS_KEY, JSON.stringify(next));
  };

  const refresh = useCallback(
    async (target?: WallpaperMode) => {
      const m = target ?? mode;
      if (!isRemoteMode(m)) return;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/wallpaper/${m}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`http_${res.status}`);
        const data = (await res.json()) as { url?: string };
        if (!data?.url) throw new Error("no_image");
        persistUrls({ ...urls, [m]: data.url });
        if (sourceOf(m).daily) {
          const today = new Date().toDateString();
          setDateCache(today);
          localStorage.setItem(DATE_KEY, today);
        }
      } catch {
        setError("壁纸拉取失败，请重试或更换壁纸源");
      } finally {
        setLoading(false);
      }
    },
    [mode, urls],
  );

  // 切换到远程源时按需自动拉取：daily 源跨天失效，随机源仅在无缓存时拉取
  useEffect(() => {
    if (!isRemoteMode(mode) || loading) return;
    const cached = urls[mode];
    const today = new Date().toDateString();
    const stale = sourceOf(mode).daily && dateCache !== today;
    if (!cached || stale) {
      void refresh(mode);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, urls, dateCache]);

  // 同步 data-wallpaper 到 <html>，CSS 据此切换 body 背景透明
  const resolvedUrl =
    mode === "gallery"
      ? (urls.gallery ?? null)
      : isRemoteMode(mode)
        ? (urls[mode] ?? null)
        : mode === "custom"
          ? customUrl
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

  // 壁纸权限兜底：无 use_custom_wallpaper 权限的用户，若残留自定义壁纸
  //（mode=custom），清空 localStorage 缓存并回退到无壁纸，防止越权残留。
  useEffect(() => {
    if (sessionStatus !== "authenticated") return;
    const email = session?.user?.email;
    const role = session?.user?.role;
    const perms = parsePermissions(session?.user?.permissions);
    const canCustom =
      isMainAdmin(email) ||
      (role === "admin" && (perms.length === 0 || perms.includes("use_custom_wallpaper")));
    if (!canCustom && mode === "custom") {
      localStorage.removeItem(CUSTOM_KEY);
      setCustomUrlState(null);
      setMode("none");
    }
  }, [sessionStatus, session, mode, setMode]);

  const setGallery = useCallback(
    (path: string) => {
      persistUrls({ ...urls, gallery: path });
      setMode("gallery");
    },
    [urls, setMode],
  );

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
      setCustomUrlState(data.url);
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
        loading,
        error,
        setMode,
        setCustomUrl,
        setGallery,
        refresh,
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
