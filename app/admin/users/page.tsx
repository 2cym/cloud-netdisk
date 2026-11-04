"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { ShieldCheck, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/utils";

type AdminUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  isBanned: boolean;
  usedBytes: number;
};

export default function AdminUsersPage() {
  const { status: authStatus } = useSession();
  const router = useRouter();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [rows, setRows] = useState<AdminUser[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/users", { cache: "no-store" });
    if (res.status === 403) {
      setAuthed(false);
      return;
    }
    if (!res.ok) return;
    setAuthed(true);
    const data = (await res.json()) as { users: AdminUser[] };
    setRows(data.users ?? []);
  }, []);

  useEffect(() => {
    if (authStatus === "loading") return;
    if (authStatus === "unauthenticated") {
      router.push("/");
      return;
    }
    void load();
  }, [authStatus, load, router]);

  async function toggleBan(u: AdminUser) {
    const action = u.isBanned ? "unban" : "ban";
    setBusyId(u.id);
    await fetch(`/api/admin/users/${u.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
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
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition bg-ink-50 text-ink-950 font-medium"
          >
            <Users className="size-4" strokeWidth={1.8} />
            人员管理
          </a>
          <a
            href="/admin/shares"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <ShieldCheck className="size-4" strokeWidth={1.8} />
            全站分享
          </a>
        </nav>
      </aside>

      <main className="flex-1 px-8 py-8">
        <div className="text-[14px] font-medium text-ink-900 mb-4">人员管理</div>
        <div className="rounded-lg border border-hairline bg-white overflow-hidden">
          <div className="grid grid-cols-[1fr_120px_100px_120px_110px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
            <span>邮箱</span>
            <span>角色</span>
            <span>已用空间</span>
            <span>状态</span>
            <span>操作</span>
          </div>

          {rows === null && (
            <div className="px-4 py-12 text-center text-[13px] text-ink-400">
              加载中…
            </div>
          )}

          {rows !== null && rows.length === 0 && (
            <div className="px-4 py-12 text-center text-[13px] text-ink-400">
              暂无用户
            </div>
          )}

          {rows !== null && rows.length > 0 && (
            <div className="divide-y divide-hairline">
              {rows.map((u) => (
                <div
                  key={u.id}
                  className={cn(
                    "grid grid-cols-[1fr_120px_100px_120px_110px] px-4 h-12 items-center text-[13px]",
                    u.isBanned && "opacity-60",
                  )}
                >
                  <div className="truncate">
                    <span className="text-ink-900">{u.email}</span>
                    {u.name && (
                      <span className="ml-2 text-[12px] text-ink-400">{u.name}</span>
                    )}
                  </div>
                  <span className="text-[12px]">
                    {u.role === "admin" ? (
                      <span className="text-ink-700">admin</span>
                    ) : (
                      <span className="text-ink-400">user</span>
                    )}
                  </span>
                  <span className="text-[12px] text-ink-400">
                    {formatBytes(u.usedBytes)}
                  </span>
                  <span className="text-[12px]">
                    {u.isBanned ? (
                      <span className="text-red-500">已封禁</span>
                    ) : (
                      <span className="text-green-600">正常</span>
                    )}
                  </span>
                  <div>
                    <button
                      onClick={() => toggleBan(u)}
                      disabled={busyId === u.id}
                      className={cn(
                        "h-7 px-2 rounded-md text-[12px] border transition disabled:opacity-40",
                        u.isBanned
                          ? "border-hairline text-ink-600 hover:bg-ink-50"
                          : "border-red-200 text-red-600 hover:bg-red-50",
                      )}
                    >
                      {u.isBanned ? "解封" : "封禁"}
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