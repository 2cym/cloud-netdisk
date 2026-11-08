"use client";

import { useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  ArrowLeft,
  Loader2,
  ScrollText,
  Share2,
  ShieldCheck,
  Server,
  Users,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useGlassSurface } from "@/components/GlassWrapper";
import { isMainAdmin } from "@/lib/roles";
import { hasPermission, type Permission } from "@/lib/permissions";
import { MobileNavToggle, closeMobileNav } from "@/components/MobileNav";

const MENUS: { href: string; label: string; icon: typeof Users; permission: Permission | null }[] = [
  { href: "/admin/users", label: "人员管理", icon: Users, permission: "manage_users_read" },
  { href: "/admin/nodes", label: "存储节点", icon: Server, permission: "manage_nodes_read" },
  // 全站分享 / 审计日志：仅主管理员（不走权限数组）
  { href: "/admin/shares", label: "全站分享", icon: Share2, permission: null },
  { href: "/admin/audit", label: "审计日志", icon: ScrollText, permission: null },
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

  // 细粒度权限：主管理员全通；permission=null 的菜单（全站分享）仅主管理员可见；
  // hasPermission 内含 write→read 隐含与旧版空数组兼容
  const mainAdmin = isMainAdmin(data?.user?.email);
  const sessUser = {
    email: data?.user?.email,
    role: data?.user?.role,
    permissions: data?.user?.permissions,
  };
  const can = (p: Permission | null) =>
    p === null ? mainAdmin : hasPermission(sessUser, p);
  const menus = MENUS.filter((m) => can(m.permission));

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

  // 有后台角色但所有细粒度权限均被收回
  if (menus.length === 0) {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">
            无后台操作权限
          </div>
          <div className="text-[13px] text-ink-400 mb-4">
            请联系主管理员分配权限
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

        <nav className="px-3 flex-1 min-h-0 overflow-y-auto no-scrollbar">
          {menus.map((m) => {
            const Icon = m.icon;
            const on = pathname === m.href || pathname.startsWith(`${m.href}/`);
            return (
              <Link
                key={m.href}
                href={m.href}
                onClick={() => closeMobileNav()}
                className={cn(
                  "w-full h-9 px-3 mb-0.5 flex items-center gap-2.5 rounded-md text-[13px] transition",
                  "text-ink-600 hover:bg-ink-50",
                  on && "bg-ink-50 text-ink-950 font-medium",
                )}
              >
                <Icon className="size-4 shrink-0" strokeWidth={1.8} />
                <span className="truncate">{m.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="px-3 py-3 border-t border-hairline">
          <Link
            href="/drive"
            className="w-full h-9 px-3 flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <ArrowLeft className="size-4 shrink-0" strokeWidth={1.8} />
            <span className="truncate">返回我的网盘</span>
          </Link>
        </div>
        </aside>
      </div>

      <main className="app-content admin-content min-w-0 px-3 sm:px-6 pb-8">
        <div className="lg:hidden mb-4">
          <MobileNavToggle />
        </div>
        {children}
      </main>
    </div>
  );
}
