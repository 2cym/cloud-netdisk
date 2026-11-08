"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useSession } from "next-auth/react";
import { useTheme } from "next-themes";
import { motion } from "framer-motion";
import { Check, Image, Monitor, Moon, Sun, UploadCloud, Loader2, RefreshCw } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { useMaterial, type Material } from "@/lib/material";
import {
  useWallpaper,
  REMOTE_SOURCES,
  sourceOf,
  type WallpaperMode,
} from "@/lib/wallpaper";
import { BUILT_IN_WALLPAPERS } from "@/lib/wallpaper-constants";
import { useGlassSurface } from "@/components/GlassWrapper";
import { MobileNavToggle } from "@/components/MobileNav";
import { isMainAdmin } from "@/lib/roles";
import { useAppearance } from "@/lib/appearance";
import { parsePermissions } from "@/lib/permissions";
import { cn } from "@/lib/utils";

const MATERIALS: {
  key: Material;
  label: string;
  desc: string;
}[] = [
  { key: "flat", label: "极简纯色", desc: "不透明、无模糊，性能最优" },
  { key: "frosted", label: "毛玻璃", desc: "24px 模糊，iOS 悬浮风格" },
  {
    key: "liquid",
    label: "液态玻璃",
    desc: "WebGL 物理折射：斯涅尔透镜边缘 + 锐利高光 + 模糊透视",
  },
];

const WALLPAPER_MODES: {
  key: WallpaperMode;
  label: string;
  desc: string;
}[] = [
  { key: "none", label: "无壁纸", desc: "纯色背景，最简洁" },
  ...REMOTE_SOURCES.map((s) => ({ key: s.id as WallpaperMode, label: s.label, desc: s.desc })),
  { key: "custom", label: "自定义上传", desc: "上传你自己的壁纸图片" },
];

export default function SettingsPage() {
  const { data: sessionData, status } = useSession();
  const isMainAdminMe = isMainAdmin(sessionData?.user?.email);
  // 自定义壁纸权限：主管理员恒有；admin 角色按权限数组（空数组 = 旧版默认全权限）
  const myPerms = parsePermissions(sessionData?.user?.permissions);
  const canCustomWallpaper =
    isMainAdminMe ||
    (sessionData?.user?.role === "admin" &&
      (myPerms.length === 0 || myPerms.includes("use_custom_wallpaper")));
  const { material, setMaterial } = useMaterial();
  const { wallpaperOpacity, glassOpacity, setWallpaperOpacity, setGlassOpacity } =
    useAppearance();
  const {
    mode: wpMode,
    url: wpUrl,
    setMode: setWpMode,
    setGallery,
    uploadCustom,
    uploading,
    loading: wpLoading,
    error: wpError,
    refresh,
  } = useWallpaper();
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const headerGlassRef = useGlassSurface<HTMLDivElement>(16);
  const previewGlassRef = useGlassSurface<HTMLDivElement>(16);

  useEffect(() => setMounted(true), []);

  const handleFileSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      await uploadCustom(file);
      e.target.value = "";
    },
    [uploadCustom],
  );

  if (status === "loading") return null;

  const isDark = mounted && resolvedTheme === "dark";

  return (
    <div className="min-h-full">
      <div className="app-sidebar">
        <Sidebar />
      </div>
      <div className="app-topbar">
        <div
          ref={headerGlassRef}
          style={{ position: "relative", zIndex: 20 }}
          className="h-16 px-3 sm:px-6 flex items-center gap-3 rounded-2xl border border-hairline glass-surface"
        >
          <MobileNavToggle />
          <div className="text-[14px] font-medium text-ink-900">设置</div>
        </div>
      </div>

      <main className="app-content pr-3 sm:pr-6 pb-16">
        <div className="max-w-[640px] mx-auto space-y-10">
            {/* 外观模式 */}
            <section>
              <h2 className="text-[14px] font-medium text-ink-900 mb-1">外观模式</h2>
              <p className="text-[12px] text-ink-400 mb-4">
                切换浅色 / 暗色，跟随系统设置时会自动适配。
              </p>
              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                <ThemeCard
                  active={mounted && resolvedTheme === "light"}
                  onClick={() => setTheme("light")}
                  icon={Sun}
                  label="浅色"
                />
                <ThemeCard
                  active={mounted && resolvedTheme === "dark"}
                  onClick={() => setTheme("dark")}
                  icon={Moon}
                  label="暗色"
                />
                <ThemeCard
                  active={mounted && resolvedTheme === "system"}
                  onClick={() => setTheme("system")}
                  icon={Monitor}
                  label="跟随系统"
                />
              </div>

              <OpacityRow
                label="壁纸遮罩"
                value={wallpaperOpacity}
                onChange={setWallpaperOpacity}
                left={<Sun className="size-3.5 text-ink-300" strokeWidth={1.8} />}
                right={<Moon className="size-3.5 text-ink-300" strokeWidth={1.8} />}
              />
            </section>

            {/* 壁纸 */}
            <section>
              <h2 className="text-[14px] font-medium text-ink-900 mb-1">壁纸</h2>
              <p className="text-[12px] text-ink-400 mb-4">
                选择全局背景壁纸。配合液态玻璃材质，壁纸细节会透过玻璃表面产生折射效果。
              </p>
              <div className="grid grid-cols-2 gap-3">
                {WALLPAPER_MODES.filter(
                  (w) => w.key !== "custom" || canCustomWallpaper,
                ).map((w) => {
                  const src =
                    w.key !== "none" && w.key !== "custom"
                      ? sourceOf(w.key as (typeof REMOTE_SOURCES)[number]["id"])
                      : null;
                  return (
                    <WallpaperCard
                      key={w.key}
                      label={w.label}
                      desc={w.desc}
                      active={wpMode === w.key}
                      loading={wpMode === w.key && wpLoading}
                      extra={
                        src?.refreshable && wpMode === w.key ? (
                          <span
                            role="button"
                            tabIndex={0}
                            onClick={(e) => {
                              e.stopPropagation();
                              void refresh(w.key);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.stopPropagation();
                                void refresh(w.key);
                              }
                            }}
                            className="mt-2 inline-flex h-7 items-center gap-1 rounded-md border border-hairline px-2 text-[12px] text-ink-600 hover:bg-ink-50 transition"
                          >
                            <RefreshCw className="size-3" strokeWidth={1.8} />
                            换一张
                          </span>
                        ) : undefined
                      }
                      onClick={() => setWpMode(w.key)}
                    />
                  );
                })}
              </div>

              {/* 当前壁纸源拉取状态 */}
              {wpMode !== "none" && wpMode !== "custom" && wpLoading && (
                <p className="mt-3 text-[12px] text-ink-400 inline-flex items-center gap-1.5">
                  <Loader2 className="size-3.5 animate-spin" strokeWidth={1.8} />
                  正在拉取壁纸…
                </p>
              )}
              {wpMode !== "none" && wpMode !== "custom" && wpError && !wpLoading && (
                <p className="mt-3 text-[12px] text-red-500">
                  {wpError}（已切换为默认壁纸，可点击卡片重试）
                </p>
              )}

              {/* 自定义上传入口（需 use_custom_wallpaper 权限） */}
              {wpMode === "custom" && canCustomWallpaper && (
                <div className="mt-3">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    hidden
                    onChange={handleFileSelect}
                  />
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                    className="h-9 px-4 rounded-md border border-hairline bg-white text-[13px] text-ink-700 hover:bg-ink-50 transition disabled:opacity-50 inline-flex items-center gap-2"
                  >
                    {uploading ? (
                      <Loader2 className="size-4 animate-spin" strokeWidth={1.8} />
                    ) : (
                      <UploadCloud className="size-4" strokeWidth={1.8} />
                    )}
                    {uploading ? "上传中…" : "选择图片上传"}
                  </button>
                </div>
              )}

              {/* 精选图库：内置高清壁纸，所有用户可用 */}
              <div className="mt-6">
                <h3 className="text-[13px] font-medium text-ink-900 mb-1">精选图库</h3>
                <p className="text-[12px] text-ink-400 mb-3">
                  内置 {BUILT_IN_WALLPAPERS.length} 张高清壁纸，点击即可设为全局背景。
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {BUILT_IN_WALLPAPERS.map((p) => {
                    const selected = wpMode === "gallery" && wpUrl === p;
                    return (
                      <button
                        key={p}
                        onClick={() => setGallery(p)}
                        className={cn(
                          "relative w-full min-w-0 aspect-video overflow-hidden rounded-lg border transition",
                          selected
                            ? "border-transparent ring-2 ring-black dark:ring-white"
                            : "border-hairline hover:border-ink-300",
                        )}
                        aria-label={`设为壁纸 ${p.split("/").pop()}`}
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={p}
                          alt=""
                          loading="lazy"
                          className="absolute inset-0 size-full object-cover"
                        />
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* 材质 */}
            <section>
              <h2 className="text-[14px] font-medium text-ink-900 mb-1">
                材质风格
              </h2>
              <p className="text-[12px] text-ink-400 mb-4">
                选择全局表面（侧边栏、顶栏、弹窗）的视觉材质。液态玻璃由 WebGL
                绘制物理折射，浏览器不支持时自动降级为毛玻璃。
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {MATERIALS.map((m) => (
                  <MaterialCard
                    key={m.key}
                    material={m.key}
                    label={m.label}
                    desc={m.desc}
                    active={material === m.key}
                    onClick={() => setMaterial(m.key)}
                  />
                ))}
              </div>

              <OpacityRow
                label="玻璃透明度"
                value={glassOpacity}
                onChange={setGlassOpacity}
                left={<span className="text-[11px] text-ink-400">通透</span>}
                right={<span className="text-[11px] text-ink-400">厚实</span>}
              />
            </section>

            {/* 预览 */}
            <section>
              <h2 className="text-[14px] font-medium text-ink-900 mb-1">预览</h2>
              <p className="text-[12px] text-ink-400 mb-4">
                下方面板的样式随当前材质与壁纸实时变化。
              </p>
              <div
                ref={previewGlassRef}
                style={{ position: "relative", zIndex: 20 }}
                className="glass-surface rounded-2xl border border-hairline p-6"
              >
                <div className="flex items-center gap-3 mb-3">
                  <div className="size-10 rounded-lg bg-ink-50 grid place-items-center">
                    <Image className="size-5 text-ink-500" strokeWidth={1.6} />
                  </div>
                  <div>
                    <div className="text-[14px] font-medium text-ink-900">
                      {isDark ? "暗色模式" : "浅色模式"} ·{" "}
                      {MATERIALS.find((m) => m.key === material)?.label}
                      {wpMode !== "none" && " · 有壁纸"}
                    </div>
                    <div className="text-[12px] text-ink-400">
                      本面板实时预览当前材质：毛玻璃为 24px 模糊悬浮，液态玻璃为
                      WebGL 边缘折射（不支持时降级为毛玻璃）
                    </div>
                  </div>
                </div>
                <div className="inline-flex items-center gap-2 rounded-full border border-hairline px-3 py-1 text-[12px] text-ink-600">
                  胶囊标签 · glass-surface
                </div>
              </div>
            </section>
          </div>
      </main>
    </div>
  );
}

function ThemeCard({
  active,
  onClick,
  icon: Icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: typeof Sun;
  label: string;
}) {
  const ref = useGlassSurface<HTMLButtonElement>(16);
  return (
    <button
      ref={ref}
      style={{ position: "relative", zIndex: 20 }}
      onClick={onClick}
      className={cn(
        "glass-surface rounded-2xl border p-4 flex flex-col items-center gap-2 transition",
        active
          ? "border-ink-400 ring-1 ring-ink-400"
          : "border-hairline hover:border-ink-300",
      )}
    >
      <Icon className="size-5 text-ink-600" strokeWidth={1.8} />
      <span className="text-[13px] text-ink-700">{label}</span>
      {active && <Check className="size-3 text-ink-700" strokeWidth={2} />}
    </button>
  );
}

function WallpaperCard({
  label,
  desc,
  active,
  loading,
  extra,
  onClick,
}: {
  label: string;
  desc: string;
  active: boolean;
  loading?: boolean;
  extra?: React.ReactNode;
  onClick: () => void;
}) {
  const ref = useGlassSurface<HTMLButtonElement>(16);
  return (
    <button
      ref={ref}
      style={{ position: "relative", zIndex: 20 }}
      onClick={onClick}
      className={cn(
        "glass-surface rounded-2xl border p-4 text-left transition",
        active
          ? "border-ink-400 ring-1 ring-ink-400"
          : "border-hairline hover:border-ink-300",
      )}
    >
      <div className="flex items-center justify-between mb-1">
        <span className="text-[13px] font-medium text-ink-900">{label}</span>
        {loading ? (
          <Loader2 className="size-3.5 animate-spin text-ink-500" strokeWidth={1.8} />
        ) : (
          active && <Check className="size-3.5 text-ink-700" strokeWidth={2} />
        )}
      </div>
      <p className="text-[11px] text-ink-400 leading-relaxed">{desc}</p>
      {extra}
    </button>
  );
}

function MaterialCard({
  material: _material,
  label,
  desc,
  active,
  onClick,
}: {
  material: Material;
  label: string;
  desc: string;
  active: boolean;
  onClick: () => void;
}) {
  const ref = useGlassSurface<HTMLButtonElement>(16);
  return (
    <motion.button
      ref={ref}
      style={{ position: "relative", zIndex: 20 }}
      whileTap={{ scale: 0.98 }}
      onClick={onClick}
      className={cn(
        "glass-surface rounded-2xl border p-4 text-left transition",
        active
          ? "border-ink-400 ring-1 ring-ink-400"
          : "border-hairline hover:border-ink-300",
      )}
    >
      <div className="flex items-center justify-between mb-1">
        <span className="text-[13px] font-medium text-ink-900">{label}</span>
        {active && <Check className="size-3.5 text-ink-700" strokeWidth={2} />}
      </div>
      <p className="text-[11px] text-ink-400 leading-relaxed">{desc}</p>
    </motion.button>
  );
}

/** 极简透明度滑块：左右各一个小提示（图标或文字），中间是原生 range */
function OpacityRow({
  label,
  value,
  onChange,
  left,
  right,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  left: ReactNode;
  right: ReactNode;
}) {
  return (
    <div className="mt-3 rounded-xl border border-hairline px-3.5 py-3">
      <div className="flex items-center justify-between mb-2">
        <span className="text-[12px] text-ink-600">{label}</span>
        <span className="text-[12px] text-ink-400 tabular-nums">{value}%</span>
      </div>
      <div className="flex items-center gap-3">
        {left}
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label={label}
          className="flex-1 h-1 cursor-pointer accent-ink-900 dark:accent-ink-100"
        />
        {right}
      </div>
    </div>
  );
}
