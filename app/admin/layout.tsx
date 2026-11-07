"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { ArrowLeft, Loader2, Share2, ShieldCheck, Server, Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { useGlassSurface } from "@/components/GlassWrapper";

const MENUS = [
  { href: "/admin/users", label: "人员管理", icon: Users },
  { href: "/admin/nodes", label: "存储节点", icon: Server },
  { href: "/admin/shares", label: "全站分享", icon: Share2 },
];

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { data, status } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const role = data?.user?.role;
  const glassRef = useGlassSurface(16);

  // 未登录：回登录页（middleware 已挡一层，这里兜底客户端跳转）
  useEffect(() => {
    if (status === "unauthenticated") {
      router.replace(`/?callbackUrl=${encodeURIComponent(pathname)}`);
    }
  }, [status, router, pathname]);

  if (status === "loading" || status === "unauthenticated") {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <Loader2 className="size-4 animate-spin text-ink-300" />
      </div>
    );
  }

  // 角色快照来自 JWT：后台改动后需目标用户重新登录才生效
  if (role !== "admin") {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">
            403 · 无访问权限
          </div>
          <div className="text-[13px] text-ink-400 mb-4">
            仅管理员可访问后台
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
    <div className="app-shell min-h-screen">
      <div className="app-sidebar">
        <aside
          ref={glassRef}
          style={{ position: "relative", zIndex: 20 }}
          className="glass-surface h-full flex flex-col rounded-2xl border border-hairline"
        >
        <div className="h-16 px-5 flex items-center gap-2 text-[15px] font-medium text-ink-950">
          <ShieldCheck className="size-5 text-ink-700" strokeWidth={1.8} />
          管理后台
        </div>

        <nav className="px-3 flex-1">
          {MENUS.map((m) => {
            const Icon = m.icon;
            const on = pathname === m.href || pathname.startsWith(`${m.href}/`);
            return (
              <Link
                key={m.href}
                href={m.href}
                className={cn(
                  "w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition",
                  "text-ink-600 hover:bg-ink-50",
                  on && "bg-ink-50 text-ink-950 font-medium",
                )}
              >
                <Icon className="size-4" strokeWidth={1.8} />
                {m.label}
              </Link>
            );
          })}
        </nav>

        <div className="px-3 py-3 border-t border-hairline">
          <Link
            href="/drive"
            className="w-full h-9 px-3 inline-flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <ArrowLeft className="size-4" strokeWidth={1.8} />
            返回我的网盘
          </Link>
        </div>
        </aside>
      </div>

      <main className="app-content min-w-0 px-6 pb-8">{children}</main>
    </div>
  );
}
