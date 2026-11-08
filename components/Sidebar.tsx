"use client";

import { signOut, useSession } from "next-auth/react";
import { motion } from "framer-motion";
import { useRouter, usePathname } from "next/navigation";
import {
  HardDrive,
  Trash2,
  LogOut,
  Share2,
  ShieldCheck,
  Settings,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useGlassSurface } from "@/components/GlassWrapper";
import { closeMobileNav } from "@/components/MobileNav";
import { FolderTree } from "@/components/FolderTree";

type NavItem = { key: string; label: string; href: string; icon: LucideIcon };

const ITEMS: NavItem[] = [
  { key: "drive", label: "全部文件", href: "/drive", icon: HardDrive },
  { key: "shares", label: "我的分享", href: "/drive/shares", icon: Share2 },
  { key: "trash", label: "回收站", href: "/drive/trash", icon: Trash2 },
];

const SETTINGS_ITEM: NavItem = {
  key: "settings",
  label: "设置",
  href: "/settings",
  icon: Settings,
};

const ADMIN_ITEM: NavItem = {
  key: "admin",
  label: "管理后台",
  href: "/admin/users",
  icon: ShieldCheck,
};

export function Sidebar() {
  const { data, status } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const [used, setUsed] = useState<number | null>(null);
  const [quota, setQuota] = useState<number | null>(null);
  const glassRef = useGlassSurface(16);

  const loadStats = useCallback(() => {
    if (status !== "authenticated") return;
    fetch("/api/stats", { cache: "no-store" })
      .then((r) =>
        r.ok
          ? (r.json() as Promise<{ usedBytes?: number; quotaBytes?: number | null }>)
          : null,
      )
      .then((d) => {
        setUsed(d?.usedBytes ?? 0);
        setQuota(d?.quotaBytes ?? null); // null = 主管理员无限制
      })
      .catch(() => setUsed(0));
  }, [status]);

  useEffect(() => {
    loadStats();
    window.addEventListener("stats:refresh", loadStats);
    return () => window.removeEventListener("stats:refresh", loadStats);
  }, [loadStats]);

  function isActive(href: string) {
    if (href === "/drive") return pathname === "/drive";
    return pathname.startsWith(href);
  }

  const isAdmin = data?.user?.role === "admin";
  const items = isAdmin
    ? [...ITEMS, ADMIN_ITEM, SETTINGS_ITEM]
    : [...ITEMS, SETTINGS_ITEM];

  return (
    <aside
      ref={glassRef}
      style={{ position: "relative", zIndex: 20 }}
      className="glass-surface h-full flex flex-col rounded-2xl border border-hairline"
    >
      <div className="h-16 px-5 flex items-center">
        <div className="text-[15px] font-medium tracking-tight text-ink-950">
          Cloud
        </div>
      </div>

      <nav className="px-3 pt-2 flex-1 min-h-0 overflow-y-auto no-scrollbar">
        {items.map((it) => {
          const Icon = it.icon;
          const on = isActive(it.href);
          return (
            <Fragment key={it.key}>
              <motion.button
                whileTap={{ scale: 0.98 }}
                onClick={() => {
                  closeMobileNav();
                  router.push(it.href);
                }}
                className={cn(
                  "w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition",
                  "text-ink-600 hover:bg-ink-50",
                  on && "bg-ink-50 text-ink-950 font-medium",
                )}
              >
                <Icon className="size-4" strokeWidth={1.8} />
                <span>{it.label}</span>
              </motion.button>
              {/* 文件夹树紧跟在「全部文件」下方 */}
              {it.key === "drive" && <FolderTree />}
            </Fragment>
          );
        })}
      </nav>

      <div className="px-4 py-3 border-t border-hairline">
        <div className="flex items-center justify-between text-[12px] text-ink-500 mb-3">
          <span>已用</span>
          <span>
            {used == null
              ? "—"
              : quota === null
                ? `${(used / 1024 / 1024 / 1024).toFixed(2)} GB / 无限制`
                : `${(used / 1024 / 1024 / 1024).toFixed(2)} / ${(quota / 1024 / 1024 / 1024).toFixed(0)} GB`}
          </span>
        </div>
        {/* 主管理员（quota === null）不渲染进度条；普通用户按已用/配额计算百分比 */}
        {quota !== null && (
          <div className="h-1 rounded-full bg-ink-100 overflow-hidden mb-3">
            <div
              className="h-full rounded-full bg-ink-800 transition-all"
              style={{
                width:
                  used == null || quota <= 0
                    ? "0%"
                    : `${Math.min(100, Math.max(2, (used / quota) * 100))}%`,
              }}
            />
          </div>
        )}
        <div className="flex items-center gap-2.5">
          <div className="size-7 rounded-full bg-ink-100 grid place-items-center text-[11px] text-ink-600">
            {(data?.user?.email ?? "?").slice(0, 1).toUpperCase()}
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-ink-900 truncate">
              {data?.user?.name ?? data?.user?.email ?? ""}
            </div>
          </div>
          <ThemeToggle />
          <motion.button
            whileTap={{ scale: 0.98 }}
            onClick={() => signOut({ callbackUrl: "/" })}
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition"
            aria-label="退出登录"
          >
            <LogOut className="size-3.5" strokeWidth={1.8} />
          </motion.button>
        </div>
      </div>
    </aside>
  );
}
