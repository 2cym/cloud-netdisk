"use client";

import { useEffect } from "react";

/**
 * 全局指针监听：仅在 data-material="liquid" 时生效。
 * 找到鼠标下方的 .glass-surface 元素，把相对位置写入 --mx / --my（百分比），
 * CSS 的 radial-gradient 会据此渲染追随鼠标的高光光斑。
 */
export function MouseTracker() {
  useEffect(() => {
    function onMove(e: PointerEvent) {
      if (document.documentElement.dataset.material !== "liquid") return;
      const target = (e.target as HTMLElement | null)?.closest?.(
        ".glass-surface",
      ) as HTMLElement | null;
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const mx = ((e.clientX - rect.left) / rect.width) * 100;
      const my = ((e.clientY - rect.top) / rect.height) * 100;
      target.style.setProperty("--mx", `${mx}%`);
      target.style.setProperty("--my", `${my}%`);
    }

    window.addEventListener("pointermove", onMove, { passive: true });
    return () => window.removeEventListener("pointermove", onMove);
  }, []);

  return null;
}
