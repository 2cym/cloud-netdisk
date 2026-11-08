"use client";

import { useEffect, useState } from "react";
import { Menu, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 移动端抽屉导航控制。
 * 通过 <html data-mobile-nav="open|closed"> 驱动 CSS（见 globals.css），
 * 避免为每个页面引入 Context / Provider。
 */

const EVENT = "mobilenav:change";

function setNav(open: boolean) {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.mobileNav = open ? "open" : "closed";
  window.dispatchEvent(new Event(EVENT));
}

export function isMobileNavOpen() {
  if (typeof document === "undefined") return false;
  return document.documentElement.dataset.mobileNav === "open";
}

export function closeMobileNav() {
  setNav(false);
}

export function MobileNavToggle({ className }: { className?: string }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const sync = () => setOpen(isMobileNavOpen());
    window.addEventListener(EVENT, sync);

    // 点击抽屉外的任意位置关闭（body::before 只是视觉遮罩，没有 DOM 可点）
    const onDocClick = (e: MouseEvent) => {
      if (!isMobileNavOpen()) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest(".app-sidebar")) return;
      if (target.closest("[data-mobilenav-toggle]")) return;
      closeMobileNav();
    };
    document.addEventListener("click", onDocClick);

    return () => {
      window.removeEventListener(EVENT, sync);
      document.removeEventListener("click", onDocClick);
    };
  }, []);

  return (
    <button
      data-mobilenav-toggle
      onClick={() => setNav(!isMobileNavOpen())}
      className={cn(
        "size-9 shrink-0 grid place-items-center rounded-md border border-hairline bg-white text-ink-600 transition lg:hidden",
        className,
      )}
      aria-label={open ? "关闭菜单" : "打开菜单"}
      aria-expanded={open}
    >
      {open ? (
        <X className="size-4" strokeWidth={1.8} />
      ) : (
        <Menu className="size-4" strokeWidth={1.8} />
      )}
    </button>
  );
}
