"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { motion } from "framer-motion";
import { RotateCcw, Trash2, FileText, FolderClosed, Trash } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { MobileNavToggle } from "@/components/MobileNav";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { useGlassSurface } from "@/components/GlassWrapper";
import { formatBytes, formatDate } from "@/lib/utils";

type TrashFile = {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  size: number;
  mime: string | null;
  deletedAt: string | null;
};

export default function TrashPage() {
  const { status } = useSession();
  const [rows, setRows] = useState<TrashFile[] | null>(null);
  const glassRef = useGlassSurface<HTMLDivElement>(16);

  const load = useCallback(async () => {
    setRows(null);
    const res = await fetch("/api/trash", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { files: TrashFile[] };
    setRows(data.files ?? []);
  }, []);

  useEffect(() => {
    if (status === "authenticated") void load();
  }, [status, load]);

  async function restore(id: string) {
    await fetch(`/api/trash/${id}`, { method: "POST" });
    void load();
  }

  async function purge(id: string) {
    await fetch(`/api/trash/${id}`, { method: "DELETE" });
    void load();
  }

  async function purgeAll() {
    await fetch("/api/trash", { method: "DELETE" });
    void load();
  }

  return (
    <div className="min-h-full">
      <div className="app-sidebar">
        <Sidebar />
      </div>
      <div className="app-topbar">
        <div
          ref={glassRef}
          style={{ position: "relative", zIndex: 20 }}
          className="h-16 px-3 sm:px-6 flex items-center gap-3 rounded-2xl border border-hairline glass-surface"
        >
          <MobileNavToggle />
          <div className="text-[14px] font-medium text-ink-900">回收站</div>
          <div className="flex-1" />
          {rows && rows.length > 0 && (
            <motion.button
              whileTap={{ scale: 0.98 }}
              onClick={purgeAll}
              className="h-9 px-3 inline-flex items-center gap-2 rounded-md border border-hairline bg-white text-[13px] text-ink-600 hover:bg-ink-50 transition"
            >
              <Trash className="size-4" strokeWidth={1.8} />
              清空回收站
            </motion.button>
          )}
        </div>
      </div>

      <main className="app-content px-3 sm:px-6 pb-16">
        <div className="max-w-[1100px] mx-auto">
          <div className="rounded-2xl border border-hairline bg-white overflow-hidden">
              <div className="grid grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_160px] px-3 lg:px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
                <span>名称</span>
                <span>大小</span>
                <span className="hidden lg:block">删除时间</span>
                <span>操作</span>
              </div>

              {rows === null && (
                <div className="divide-y divide-hairline">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <SkeletonRow
                      key={i}
                      grid="grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_160px]"
                    />
                  ))}
                </div>
              )}

              {rows !== null && rows.length === 0 && (
                <div className="px-4 py-16 text-center text-[13px] text-ink-400">
                  回收站是空的
                </div>
              )}

              {rows !== null && rows.length > 0 && (
                <div className="divide-y divide-hairline">
                  {rows.map((f) => (
                    <div
                      key={f.id}
                      className="group grid grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_160px] px-3 lg:px-4 h-12 items-center text-[13px] hover:bg-ink-50/60"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {f.isFolder ? (
                          <FolderClosed className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
                        ) : (
                          <FileText className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
                        )}
                        <span className="truncate text-ink-900">{f.name}</span>
                      </div>
                      <span className="text-[12px] text-ink-400">
                        {f.isFolder ? "—" : formatBytes(f.size)}
                      </span>
                      <span className="hidden lg:block text-[12px] text-ink-400">
                        {f.deletedAt ? formatDate(f.deletedAt) : "—"}
                      </span>
                      <div className="touch-actions flex items-center gap-1 opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity">
                        <motion.button
                          whileTap={{ scale: 0.98 }}
                          onClick={() => restore(f.id)}
                          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
                          aria-label="恢复"
                        >
                          <RotateCcw className="size-3.5" strokeWidth={1.8} />
                        </motion.button>
                        <motion.button
                          whileTap={{ scale: 0.98 }}
                          onClick={() => purge(f.id)}
                          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
                          aria-label="彻底删除"
                        >
                          <Trash2 className="size-3.5" strokeWidth={1.8} />
                        </motion.button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
      </main>
    </div>
  );
}