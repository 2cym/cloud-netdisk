"use client";

import { motion } from "framer-motion";
import { FolderPlus, Search } from "lucide-react";
import { useGlassSurface } from "@/components/GlassWrapper";
import { MobileNavToggle } from "@/components/MobileNav";

export function Topbar({
  onNewFolder,
  canCreate,
  busy,
  search,
  onSearchChange,
}: {
  onNewFolder: () => void;
  canCreate: boolean;
  busy: boolean;
  search: string;
  onSearchChange: (v: string) => void;
}) {
  const glassRef = useGlassSurface(16);
  return (
    <header
      ref={glassRef}
      style={{ position: "relative", zIndex: 20 }}
      className="glass-surface h-16 px-3 sm:px-6 flex items-center gap-2 sm:gap-4 rounded-2xl border border-hairline"
    >
      <MobileNavToggle />

      <div className="relative flex-1 max-w-[360px]">
        <Search className="size-4 absolute left-3 top-1/2 -translate-y-1/2 text-ink-300" strokeWidth={1.8} />
        <input
          value={search}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder="搜索"
          className="w-full h-9 pl-9 pr-3 rounded-md border border-hairline bg-white text-[13px] outline-none focus:border-ink-400 transition"
        />
      </div>

      <div className="hidden sm:block flex-1" />

      <motion.button
        whileTap={{ scale: 0.98 }}
        disabled={!canCreate || busy}
        onClick={onNewFolder}
        className="h-9 px-2.5 sm:px-3 inline-flex items-center gap-2 rounded-md border border-hairline bg-white text-[13px] text-ink-700 hover:bg-ink-50 transition disabled:opacity-50 shrink-0"
        aria-label="新建文件夹"
      >
        <FolderPlus className="size-4" strokeWidth={1.8} />
        <span className="hidden sm:inline">新建文件夹</span>
      </motion.button>
    </header>
  );
}