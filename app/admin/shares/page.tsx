"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { ShieldCheck, Users, Link2 } from "lucide-react";
import { formatBytes, formatDate } from "@/lib/utils";

type AdminShare = {
  id: string;
  token: string;
  hasPassword: boolean;
  expiresAt: string | null;
  createdAt: string | null;
  downloadCount: number;
  fileName: string;
  fileSize: number;
  ownerEmail: string;
};

export default function AdminSharesPage() {
  const { status: authStatus } = useSession();
  const router = useRouter();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [rows, setRows] = useState<AdminShare[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/shares", { cache: "no-store" });
    if (res.status === 403) {
      setAuthed(false);
      return;
    }
    if (!res.ok) return;
    setAuthed(true);
    const data = (await res.json()) as { shares: AdminShare[] };
    setRows(data.shares ?? []);
  }, []);

  useEffect(() => {
    if (authStatus === "loading") return;
    if (authStatus === "unauthenticated") {
      router.push("/");
      return;
    }
    void load();
  }, [authStatus, load, router]);

  async function cancelShare(id: string) {
    setBusyId(id);
    await fetch(`/api/admin/shares/${id}`, { method: "DELETE" });
    setBusyId(null);
    void load();
  }

  if (authed === false) {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">403 · 无访问权限</div>
          <div className="text-[13px] text-ink-400">仅管理员可访问后台</div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-[#f7f8fa]">
      <aside className="w-[240px] shrink-0 border-r border-hairline bg-white/80">
        <div className="h-[64px] px-5 flex items-center gap-2 text-[15px] font-medium text-ink-950">
          <ShieldCheck className="size-5 text-ink-700" strokeWidth={1.8} />
          管理后台
        </div>
        <nav className="px-3">
          <a
            href="/admin/users"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <Users className="size-4" strokeWidth={1.8} />
            人员管理
          </a>
          <a
            href="/admin/shares"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition bg-ink-50 text-ink-950 font-medium"
          >
            <Link2 className="size-4" strokeWidth={1.8} />
            全站分享
          </a>
        </nav>
      </aside>

      <main className="flex-1 px-8 py-8">
        <div className="text-[14px] font-medium text-ink-900 mb-4">全站分享</div>
        <div className="rounded-lg border border-hairline bg-white overflow-hidden">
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
                    <span className="text-[11px] text-ink-400">{formatBytes(s.fileSize)}</span>
                  </div>
                  <span className="truncate text-ink-600">{s.ownerEmail}</span>
                  <span className="text-[12px]">{s.hasPassword ? "有" : "无"}</span>
                  <span className="text-[12px] text-ink-400">{s.downloadCount}</span>
                  <span className="text-[12px] text-ink-400">
                    {s.expiresAt ? formatDate(s.expiresAt) : "永久"}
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
      </main>
    </div>
  );
}