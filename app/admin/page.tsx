"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Users, Server, Share2, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";

type AdminStatus = "loading" | "ok" | "forbidden" | "unauthorized";

export default function AdminPage() {
  const { status: authStatus } = useSession();
  const router = useRouter();
  const [adminStatus, setAdminStatus] = useState<AdminStatus>("loading");
  const [active, setActive] = useState("members");

  useEffect(() => {
    if (authStatus === "loading") return;
    if (authStatus === "unauthenticated") {
      setAdminStatus("unauthorized");
      return;
    }
    fetch("/api/admin", { cache: "no-store" })
      .then((r) => {
        if (r.status === 403) return setAdminStatus("forbidden");
        if (!r.ok) return setAdminStatus("forbidden");
        setAdminStatus("ok");
      })
      .catch(() => setAdminStatus("forbidden"));
  }, [authStatus]);

  if (adminStatus === "unauthorized") {
    return (
      <div className="min-h-screen grid place-items-center bg-white text-[14px] text-ink-500">
        <button
          className="text-ink-700 underline"
          onClick={() => router.push("/")}
        >
          请先登录后访问
        </button>
      </div>
    );
  }

  if (adminStatus === "forbidden") {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">403 · 无访问权限</div>
          <div className="text-[13px] text-ink-400">仅管理员可访问后台</div>
        </div>
      </div>
    );
  }

  if (adminStatus === "loading") {
    return (
      <div className="min-h-screen grid place-items-center bg-white text-[13px] text-ink-400">
        校验中…
      </div>
    );
  }

  const MENUS = [
    { key: "members", label: "人员管理", icon: Users },
    { key: "storage", label: "存储节点", icon: Server },
    { key: "shares", label: "全站分享", icon: Share2 },
  ];

  return (
    <div className="min-h-screen flex bg-[#f7f8fa]">
      {/* 极简后台侧边栏 */}
      <aside className="w-[240px] shrink-0 border-r border-hairline bg-white/80">
        <div className="h-[64px] px-5 flex items-center gap-2 text-[15px] font-medium text-ink-950">
          <ShieldCheck className="size-5 text-ink-700" strokeWidth={1.8} />
          管理后台
        </div>
        <nav className="px-3">
          {MENUS.map((m) => {
            const Icon = m.icon;
            const on = active === m.key;
            return (
              <button
                key={m.key}
                onClick={() => setActive(m.key)}
                className={cn(
                  "w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition",
                  "text-ink-600 hover:bg-ink-50",
                  on && "bg-ink-50 text-ink-950 font-medium",
                )}
              >
                <Icon className="size-4" strokeWidth={1.8} />
                {m.label}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* 内容区骨架 */}
      <main className="flex-1 px-8 py-8">
        <div className="text-[14px] text-ink-400">
          {active === "members" && "人员管理：列出所有用户、调整角色（待开发）"}
          {active === "storage" && "存储节点：查看各节点用量与状态（待开发）"}
          {active === "shares" && "全站分享：审计所有分享链接（待开发）"}
        </div>
      </main>
    </div>
  );
}