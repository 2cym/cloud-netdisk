"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { motion } from "framer-motion";
import { FileText, Link2, X, Lock } from "lucide-react";
import { Sidebar } from "@/components/Sidebar";
import { MobileNavToggle } from "@/components/MobileNav";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { formatBytes, formatDate } from "@/lib/utils";

type ShareRecord = {
  id: string;
  token: string;
  hasPassword: boolean;
  expiresAt: string | null;
  createdAt: string | null;
  fileId: string;
  fileName: string;
  fileSize: number;
  /** 分享状态：active / expired / limit_reached */
  status: "active" | "expired" | "limit_reached";
  /** 下载次数上限；null = 不限 */
  maxDownloads: number | null;
  downloadCount: number;
};

export default function SharesPage() {
  const { status } = useSession();
  const [rows, setRows] = useState<ShareRecord[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRows(null);
    const res = await fetch("/api/shares", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { shares: ShareRecord[] };
    setRows(data.shares ?? []);
  }, []);

  useEffect(() => {
    if (status === "authenticated") void load();
  }, [status, load]);

  async function cancelShare(id: string) {
    setBusyId(id);
    await fetch(`/api/shares/${id}`, { method: "DELETE" });
    setBusyId(null);
    void load();
  }

  function copyLink(record: ShareRecord) {
    const url = `${location.origin}/s/${record.token}`;
    navigator.clipboard?.writeText(url).catch(() => {});
  }

  return (
    <div className="min-h-full">
      <div className="app-sidebar">
        <Sidebar />
      </div>
      <div className="app-topbar">
        <div className="h-16 px-3 sm:px-6 flex items-center gap-3 rounded-2xl border border-hairline glass-surface">
          <MobileNavToggle />
          <div className="text-[14px] font-medium text-ink-900">我的分享</div>
          <div className="flex-1" />
        </div>
      </div>

      <main className="app-content pr-3 sm:pr-6 pb-16">
        <div className="max-w-[1100px] mx-auto">
          <div className="rounded-2xl border border-hairline bg-white overflow-hidden">
              <div className="grid grid-cols-[1fr_64px_96px] lg:grid-cols-[1fr_110px_90px_150px_120px] px-3 lg:px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
                <span>文件</span>
                <span>大小</span>
                <span className="hidden lg:block">密码</span>
                <span className="hidden lg:block">过期时间</span>
                <span>操作</span>
              </div>

              {rows === null && (
                <div className="divide-y divide-hairline">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <SkeletonRow
                      key={i}
                      grid="grid-cols-[1fr_64px_96px] lg:grid-cols-[1fr_110px_90px_150px_120px]"
                    />
                  ))}
                </div>
              )}

              {rows !== null && rows.length === 0 && (
                <div className="px-4 py-16 text-center text-[13px] text-ink-400">
                  还没有分享记录
                </div>
              )}

              {rows !== null && rows.length > 0 && (
                <div className="divide-y divide-hairline">
                  {rows.map((s) => (
                    <div
                      key={s.id}
                      className="group grid grid-cols-[1fr_64px_96px] lg:grid-cols-[1fr_110px_90px_150px_120px] px-3 lg:px-4 h-12 items-center text-[13px] hover:bg-ink-50/60"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <FileText className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
                        <span className="truncate text-ink-900">{s.fileName}</span>
                        <button
                          onClick={() => copyLink(s)}
                          className="text-ink-400 hover:text-ink-700 shrink-0"
                          aria-label="复制链接"
                        >
                          <Link2 className="size-3.5" strokeWidth={1.8} />
                        </button>
                        <span className="hidden sm:inline text-[11px] text-ink-400 shrink-0">
                          下载 {s.downloadCount}
                          {s.maxDownloads !== null && ` / ${s.maxDownloads}`}
                        </span>
                        {s.status !== "active" && (
                          <span className="text-[11px] text-red-500 shrink-0">
                            {s.status === "expired" ? "已过期" : "已达下载上限"}
                          </span>
                        )}
                      </div>
                      <span className="text-[12px] text-ink-400">
                        {formatBytes(s.fileSize)}
                      </span>
                      <span className="hidden lg:inline-flex text-[12px] text-ink-400 items-center gap-1">
                        {s.hasPassword ? (
                          <>
                            <Lock className="size-3" strokeWidth={1.8} /> 有
                          </>
                        ) : (
                          "无"
                        )}
                      </span>
                      <span className="hidden lg:block text-[12px] text-ink-400">
                        {s.expiresAt ? formatDate(s.expiresAt) : "永久"}
                      </span>
                      <div className="flex items-center gap-1">
                        <motion.button
                          whileTap={{ scale: 0.98 }}
                          onClick={() => cancelShare(s.id)}
                          disabled={busyId === s.id}
                          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-red-600 hover:bg-ink-100 transition disabled:opacity-40"
                          aria-label="取消分享"
                        >
                          <X className="size-3.5" strokeWidth={1.8} />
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