"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";

type AdminUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  isBanned: boolean;
  isMainAdmin: boolean;
  usedBytes: number;
};

type Action = "ban" | "unban" | "promote" | "demote";

const ERROR_TEXT: Record<string, string> = {
  main_admin_protected: "主管理员受保护，禁止封禁或降级",
  cannot_ban_self: "不能封禁自己",
  cannot_demote_self: "不能取消自己的管理员权限",
  user_not_found: "用户不存在",
  forbidden: "无权限",
  unauthorized: "登录状态已失效，请重新登录",
};

export default function AdminUsersPage() {
  const [rows, setRows] = useState<AdminUser[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/users", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      setMessage(ERROR_TEXT.forbidden);
      return;
    }
    const data = (await res.json()) as { users: AdminUser[] };
    setRows(data.users ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(u: AdminUser, action: Action) {
    setBusyId(u.id);
    setMessage(null);
    const res = await fetch(`/api/admin/users/${u.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    setBusyId(null);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "操作失败");
      return;
    }
    if (action === "promote" || action === "demote") {
      setMessage("角色已更新，目标用户需重新登录后生效");
    }
    void load();
  }

  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <div className="text-[14px] font-medium text-ink-900">人员管理</div>
      </div>

      {message && (
        <div className="mb-3 rounded-md border border-hairline bg-white px-3 h-9 inline-flex items-center text-[12px] text-ink-600">
          {message}
        </div>
      )}

      <div className="rounded-lg border border-hairline glass-surface overflow-hidden">
        <div className="grid grid-cols-[1fr_140px_110px_100px_180px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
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
            {rows.map((u) => {
              const isAdmin = u.role === "admin";
              const locked = u.isMainAdmin; // 主管理员：两个按钮都禁用
              return (
                <div
                  key={u.id}
                  className={cn(
                    "grid grid-cols-[1fr_140px_110px_100px_180px] px-4 h-12 items-center text-[13px]",
                    u.isBanned && "opacity-60",
                  )}
                >
                  <div className="truncate">
                    <span className="text-ink-900">{u.email}</span>
                    {u.name && (
                      <span className="ml-2 text-[12px] text-ink-400">{u.name}</span>
                    )}
                  </div>

                  <span className="text-[12px] inline-flex items-center gap-1">
                    {u.isMainAdmin ? (
                      <span className="inline-flex items-center gap-1 text-ink-700">
                        <ShieldCheck className="size-3" strokeWidth={2} />
                        主管理员
                      </span>
                    ) : isAdmin ? (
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

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => run(u, isAdmin ? "demote" : "promote")}
                      disabled={busyId === u.id || locked}
                      title={locked ? "主管理员不可降级" : undefined}
                      className={cn(
                        "h-7 px-2 rounded-md text-[12px] border transition disabled:opacity-40 disabled:cursor-not-allowed",
                        "border-hairline text-ink-600 hover:bg-ink-50",
                      )}
                    >
                      {isAdmin ? "取消管理员" : "设为管理员"}
                    </button>
                    <button
                      onClick={() => run(u, u.isBanned ? "unban" : "ban")}
                      disabled={busyId === u.id || locked}
                      title={locked ? "主管理员不可封禁" : undefined}
                      className={cn(
                        "h-7 px-2 rounded-md text-[12px] border transition disabled:opacity-40 disabled:cursor-not-allowed",
                        u.isBanned
                          ? "border-hairline text-ink-600 hover:bg-ink-50"
                          : "border-red-200 text-red-600 hover:bg-red-50",
                      )}
                    >
                      {u.isBanned ? "解封" : "封禁"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
