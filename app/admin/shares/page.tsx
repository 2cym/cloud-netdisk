"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { formatBytes, formatDate } from "@/lib/utils";
import { isMainAdmin } from "@/lib/roles";

type AdminShare = {
  id: string;
  token: string;
  hasPassword: boolean;
  expiresAt: string | null;
  createdAt: string | null;
  downloadCount: number;
  /** 下载次数上限；null = 不限 */
  maxDownloads: number | null;
  /** 分享状态 */
  status: "active" | "expired" | "limit_reached";
  fileName: string;
  fileSize: number;
  ownerEmail: string;
};

export default function AdminSharesPage() {
  const { data: sessionData, status: sessionStatus } = useSession();
  const [rows, setRows] = useState<AdminShare[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // 全站分享仅主管理员：会话确认后直接 403，防止输 URL 白嫖
  const allowed = isMainAdmin(sessionData?.user?.email);

  const load = useCallback(async () => {
    if (!allowed) return;
    const res = await fetch("/api/admin/shares", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { shares: AdminShare[] };
    setRows(data.shares ?? []);
  }, [allowed]);

  useEffect(() => {
    void load();
  }, [load]);

  async function cancelShare(id: string) {
    setBusyId(id);
    await fetch(`/api/admin/shares/${id}`, { method: "DELETE" });
    setBusyId(null);
    void load();
  }

  // 会话加载完成后仍非主管理员 → 403 面板
  if (sessionStatus !== "loading" && !allowed) {
    return (
      <div className="min-h-[50vh] grid place-items-center">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">
            403 · 无访问权限
          </div>
          <div className="text-[13px] text-ink-400 mb-4">
            全站分享仅主管理员可查看
          </div>
          <Link
            href="/drive"
            className="text-[13px] text-ink-700 underline hover:text-ink-950"
          >
            返回我的网盘
          </Link>
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="text-[14px] font-medium text-ink-900 mb-4">全站分享</div>
      <div className="rounded-2xl border border-hairline bg-white overflow-x-auto admin-scroll">
        <div className="grid grid-cols-[1fr_1fr_100px_110px_120px_100px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
          <span>文件</span>
          <span>分享人</span>
          <span>密码</span>
          <span>下载次数</span>
          <span>过期时间</span>
          <span>操作</span>
        </div>

        {rows === null && (
          <div className="px-4 py-12 text-center text-[13px] text-ink-400">
            加载中…
          </div>
        )}

        {rows !== null && rows.length === 0 && (
          <div className="px-4 py-12 text-center text-[13px] text-ink-400">
            暂无分享记录
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <div className="divide-y divide-hairline">
            {rows.map((s) => (
              <div
                key={s.id}
                className="grid grid-cols-[1fr_1fr_100px_110px_120px_100px] px-4 h-12 items-center text-[13px]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate text-ink-900">{s.fileName}</span>
                  <span className="text-[11px] text-ink-400">
                    {formatBytes(s.fileSize)}
                  </span>
                </div>
                <span className="truncate text-ink-600">{s.ownerEmail}</span>
                <span className="text-[12px]">{s.hasPassword ? "有" : "无"}</span>
                <span className="text-[12px] text-ink-400">
                  {s.downloadCount}
                  {s.maxDownloads !== null ? ` / ${s.maxDownloads}` : ""}
                  {s.status === "limit_reached" && (
                    <span className="text-red-500 ml-1">已达上限</span>
                  )}
                </span>
                <span className="text-[12px] text-ink-400">
                  {s.expiresAt ? formatDate(s.expiresAt) : "永久"}
                  {s.status === "expired" && (
                    <span className="text-red-500 ml-1">已过期</span>
                  )}
                </span>
                <div>
                  <button
                    onClick={() => cancelShare(s.id)}
                    disabled={busyId === s.id}
                    className="h-7 px-2 rounded-md text-[12px] border border-red-200 text-red-600 hover:bg-red-50 transition disabled:opacity-40"
                  >
                    强制取消
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
