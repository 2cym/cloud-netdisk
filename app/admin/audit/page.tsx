"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSession } from "next-auth/react";
import { isMainAdmin } from "@/lib/roles";

type AuditLog = {
  id: string;
  userId: string | null;
  userEmail: string | null;
  action: string;
  actionLabel: string;
  targetId: string | null;
  details: string | null;
  createdAt: string | null;
};

type ActionOption = { value: string; label: string };

function formatTime(iso: string | null) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(
    d.getHours(),
  )}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export default function AdminAuditPage() {
  const { data: sessionData, status: sessionStatus } = useSession();
  const [rows, setRows] = useState<AuditLog[] | null>(null);
  const [actions, setActions] = useState<ActionOption[]>([]);
  const [action, setAction] = useState("");

  // 审计日志仅主管理员：会话确认后直接 403，防止输 URL 白嫖
  const allowed = isMainAdmin(sessionData?.user?.email);

  const load = useCallback(async () => {
    if (!allowed) return;
    const qs = action ? `?action=${encodeURIComponent(action)}` : "";
    const res = await fetch(`/api/admin/audit${qs}`, { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as {
      logs: AuditLog[];
      actions: ActionOption[];
    };
    setRows(data.logs ?? []);
    setActions(data.actions ?? []);
  }, [allowed, action]);

  useEffect(() => {
    void load();
  }, [load]);

  if (sessionStatus !== "loading" && !allowed) {
    return (
      <div className="min-h-[50vh] grid place-items-center">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">
            403 · 无访问权限
          </div>
          <div className="text-[13px] text-ink-400 mb-4">
            审计日志仅主管理员可查看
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
      <div className="flex items-center justify-between mb-4">
        <div className="text-[14px] font-medium text-ink-900">审计日志</div>
        <select
          value={action}
          onChange={(e) => setAction(e.target.value)}
          className="h-8 px-2 rounded-md border border-hairline bg-white text-[12px] text-ink-700"
        >
          <option value="">全部动作</option>
          {actions.map((a) => (
            <option key={a.value} value={a.value}>
              {a.label}
            </option>
          ))}
        </select>
      </div>

      <div className="rounded-2xl border border-hairline bg-white overflow-x-auto admin-scroll">
        <div className="grid grid-cols-[150px_1fr_110px_150px_1fr] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
          <span>时间</span>
          <span>操作者</span>
          <span>动作</span>
          <span>目标</span>
          <span>详情</span>
        </div>

        {rows === null && (
          <div className="px-4 py-12 text-center text-[13px] text-ink-400">
            加载中…
          </div>
        )}

        {rows !== null && rows.length === 0 && (
          <div className="px-4 py-12 text-center text-[13px] text-ink-400">
            暂无审计记录
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <div className="divide-y divide-hairline">
            {rows.map((r) => (
              <div
                key={r.id}
                className="grid grid-cols-[150px_1fr_110px_150px_1fr] px-4 min-h-12 py-2 items-center text-[13px]"
              >
                <span className="text-[12px] text-ink-400 tabular-nums">
                  {formatTime(r.createdAt)}
                </span>
                <span className="truncate text-ink-900" title={r.userEmail ?? ""}>
                  {r.userEmail ?? "—"}
                </span>
                <span className="text-[12px] text-ink-600">{r.actionLabel}</span>
                <span
                  className="truncate text-[12px] text-ink-400 font-mono"
                  title={r.targetId ?? ""}
                >
                  {r.targetId ?? "—"}
                </span>
                <span
                  className="truncate text-[12px] text-ink-500 font-mono"
                  title={r.details ?? ""}
                >
                  {r.details ?? "—"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-3 text-[12px] text-ink-400">
        最多展示最近 100 条；可切换动作筛选。日志写入失败不会阻断业务操作。
      </div>
    </>
  );
}
