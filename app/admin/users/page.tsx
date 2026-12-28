"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { motion } from "framer-motion";
import { Loader2, ShieldCheck, X } from "lucide-react";
import { cn, formatBytes } from "@/lib/utils";
import { isMainAdmin } from "@/lib/roles";
import {
  PERMISSIONS,
  PERMISSION_MODULES,
  hasPermission,
  moduleLevel,
  type ModuleKey,
  type ModuleLevel,
  type Permission,
  type PermissionStateKind,
} from "@/lib/permissions";

type AdminUser = {
  id: string;
  email: string;
  name: string | null;
  role: string;
  isBanned: boolean;
  isMainAdmin: boolean;
  usedBytes: number;
  quotaBytes: number;
  /** 每日下载流量配额（字节）；null = 不限 */
  downloadQuotaBytes: number | null;
  /** 当日（UTC）已计入的下载字节数 */
  downloadUsedToday: number;
  /** 当日用量的 UTC 日期键 */
  downloadUsageDay: string;
  /** 每日创建分享上限（次/UTC 日）；null = 不限 */
  shareCreateLimit: number | null;
  /** 当日（UTC）已创建的分享数 */
  shareCreatedToday: number;
  permissions: Permission[];
  /**
   * 权限状态四态（第四阶段安全审计 S-2）：
   * legacy-unset 表示「从未配置过」，后端仍按全部权限对待，
   * 与界面按 permissions 显示的「无权限」相反——必须显式提示，避免静默。
   */
  permissionsState: PermissionStateKind;
};

type Action = "ban" | "unban" | "promote" | "demote";

// 列定义是唯一事实来源：GRID 的轨道数必须与 COLUMNS 长度一致（当前 5 列）
const COLUMNS = ["邮箱", "角色", "空间用量", "状态", "操作"] as const;
const GRID = "grid grid-cols-[1fr_130px_190px_90px_250px]";

const ERROR_TEXT: Record<string, string> = {
  main_admin_protected: "主管理员受保护，禁止封禁、降级或调整配额",
  cannot_ban_self: "不能封禁自己",
  cannot_demote_self: "不能取消自己的管理员权限",
  user_not_found: "用户不存在",
  invalid_download_quota: "每日下载配额数值无效",
  invalid_share_limit: "分享创建上限数值无效",
  forbidden: "无权限",
  unauthorized: "登录状态已失效，请重新登录",
};

export default function AdminUsersPage() {
  const { data: sessionData } = useSession();
  const isMainAdminMe = isMainAdmin(sessionData?.user?.email);
  // 只读模式：无 manage_users_write 时隐藏一切操作按钮（服务端同样强制校验）
  const canWrite = hasPermission(
    {
      email: sessionData?.user?.email,
      role: sessionData?.user?.role,
      permissions: sessionData?.user?.permissions,
    },
    "manage_users_write",
  );
  const [rows, setRows] = useState<AdminUser[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // 调整配额弹窗
  const [quotaTarget, setQuotaTarget] = useState<AdminUser | null>(null);
  const [quotaGb, setQuotaGb] = useState("");
  const [quotaBusy, setQuotaBusy] = useState(false);
  // 每日下载流量配额（与存储配额分开保存，避免一次操作只落一半）
  const [dlQuotaGb, setDlQuotaGb] = useState("");
  const [dlQuotaUnlimited, setDlQuotaUnlimited] = useState(true);
  const [dlQuotaBusy, setDlQuotaBusy] = useState(false);
  // 每日分享创建上限（次/UTC 日）：独立维度，与存储/下载配额分开保存
  const [scLimitUnlimited, setScLimitUnlimited] = useState(true);
  const [scLimitValue, setScLimitValue] = useState("");
  const [scLimitBusy, setScLimitBusy] = useState(false);
  // 权限设置弹窗（仅主管理员）：按模块 无/只读/读写 + 壁纸独立开关
  const [permTarget, setPermTarget] = useState<AdminUser | null>(null);
  const [permLevels, setPermLevels] = useState<Record<ModuleKey, ModuleLevel>>({
    users: "none",
    nodes: "none",
  });
  const [permWallpaper, setPermWallpaper] = useState(false);
  const [permBusy, setPermBusy] = useState(false);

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
    const data = (await res.json().catch(() => null)) as {
      permissionsConfigured?: boolean;
    } | null;
    if (action === "promote") {
      // 提升后权限必须显式落定，否则被提升者拿不到任何管理权限
      // （第四阶段安全审计 S-2：旧逻辑会让「提升为管理员」= 授予全部权限）
      setMessage(
        data?.permissionsConfigured === false
          ? "已设为管理员。该账号目前没有任何权限，请点「权限」为其分配；权限改动需对方重新登录后生效。"
          : "角色已更新，目标用户需重新登录后生效",
      );
    } else if (action === "demote") {
      setMessage("角色已更新，目标用户需重新登录后生效");
    }
    void load();
  }

  function openQuota(u: AdminUser) {
    setQuotaTarget(u);
    setQuotaGb((u.quotaBytes / 1024 / 1024 / 1024).toString());
    // 下载配额为 null = 不限；否则换算成 GB 供编辑
    setDlQuotaUnlimited(u.downloadQuotaBytes === null);
    setDlQuotaGb(
      u.downloadQuotaBytes === null
        ? ""
        : (u.downloadQuotaBytes / 1024 / 1024 / 1024).toString(),
    );
    // 分享创建上限：null = 不限；否则原样（次/日）
    setScLimitUnlimited(u.shareCreateLimit === null);
    setScLimitValue(
      u.shareCreateLimit === null ? "" : u.shareCreateLimit.toString(),
    );
  }

  async function saveQuota() {
    if (!quotaTarget) return;
    const gb = Number(quotaGb);
    if (!Number.isFinite(gb) || gb < 0) {
      setMessage("请输入有效的配额数值（GB）");
      return;
    }
    setQuotaBusy(true);
    const res = await fetch(`/api/admin/users/${quotaTarget.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_quota", quotaBytes: Math.floor(gb * 1024 * 1024 * 1024) }),
    });
    setQuotaBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "配额更新失败");
      return;
    }
    setQuotaTarget(null);
    setMessage("配额已更新，实时生效");
    void load();
  }

  async function saveDownloadQuota() {
    if (!quotaTarget) return;
    // 「不限」→ null；否则按 GB 换算成字节
    let downloadQuotaBytes: number | null = null;
    if (!dlQuotaUnlimited) {
      const gb = Number(dlQuotaGb);
      if (!Number.isFinite(gb) || gb < 0) {
        setMessage("请输入有效的每日下载配额（GB）");
        return;
      }
      downloadQuotaBytes = Math.floor(gb * 1024 * 1024 * 1024);
    }
    setDlQuotaBusy(true);
    const res = await fetch(`/api/admin/users/${quotaTarget.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_download_quota", downloadQuotaBytes }),
    });
    setDlQuotaBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "下载配额更新失败");
      return;
    }
    setQuotaTarget(null);
    setMessage(
      downloadQuotaBytes === null
        ? "已取消每日下载限额（不限）"
        : "每日下载限额已更新，实时生效",
    );
    void load();
  }

  async function saveShareLimit() {
    if (!quotaTarget) return;
    // 「不限」→ null；否则按次/日取非负整数
    let shareCreateLimit: number | null = null;
    if (!scLimitUnlimited) {
      const v = Number(scLimitValue);
      if (!Number.isFinite(v) || v < 0) {
        setMessage("请输入有效的每日分享创建上限（次）");
        return;
      }
      shareCreateLimit = Math.floor(v);
    }
    setScLimitBusy(true);
    const res = await fetch(`/api/admin/users/${quotaTarget.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set_share_limit", shareCreateLimit }),
    });
    setScLimitBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "分享创建上限更新失败");
      return;
    }
    setQuotaTarget(null);
    setMessage(
      shareCreateLimit === null
        ? "已取消每日分享创建上限（不限）"
        : `每日分享创建上限已更新为 ${shareCreateLimit} 次`,
    );
    void load();
  }

  function openPerm(u: AdminUser) {
    setPermTarget(u);
    // 弹窗必须展示**实际生效的权限**，而不是 permissions 数组的字面值。
    // legacy-unset（从未配置过）在后端仍按「全部权限」对待，
    // 若按字面值显示成「无权限」，主管理员点一次保存就会把对方锁死在后台外。
    const effective: Permission[] =
      u.permissionsState === "legacy-unset" ? [...PERMISSIONS] : u.permissions;
    const levels = {} as Record<ModuleKey, ModuleLevel>;
    for (const mod of PERMISSION_MODULES) {
      levels[mod.key] = moduleLevel(effective, mod);
    }
    setPermLevels(levels);
    setPermWallpaper(effective.includes("use_custom_wallpaper"));
  }

  async function savePerm() {
    if (!permTarget) return;
    const next: Permission[] = [];
    for (const mod of PERMISSION_MODULES) {
      const lv = permLevels[mod.key];
      if (lv === "read" || lv === "write") next.push(mod.read);
      if (lv === "write") next.push(mod.write);
    }
    if (permWallpaper) next.push("use_custom_wallpaper");
    setPermBusy(true);
    const res = await fetch(`/api/admin/users/${permTarget.id}/permissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: next }),
    });
    setPermBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "权限更新失败");
      return;
    }
    setPermTarget(null);
    setMessage("权限已更新，目标用户需重新登录后生效");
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
      {!canWrite && (
        <div className="mb-3 rounded-md border border-hairline bg-white px-3 h-9 inline-flex items-center gap-1.5 text-[12px] text-ink-500">
          <ShieldCheck className="size-3.5" strokeWidth={1.8} />
          当前为只读权限，操作已隐藏
        </div>
      )}

      <div className="rounded-2xl border border-hairline bg-white overflow-x-auto admin-scroll">
        <div
          className={cn(
            GRID,
            "px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500",
          )}
        >
          {COLUMNS.map((label) => (
            <span key={label} className="whitespace-nowrap">
              {label}
            </span>
          ))}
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
              const locked = u.isMainAdmin; // 主管理员：禁止封禁/降级/调配额
              return (
                <div
                  key={u.id}
                  className={cn(
                    GRID,
                    "px-4 h-12 items-center text-[13px]",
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
                      <span className="inline-flex items-center gap-1 text-ink-700">
                        admin
                        {u.permissionsState === "legacy-unset" && (
                          <span
                            title="该账号的权限从未配置过，按旧版规则等同全部权限。点「权限」查看其实际生效的权限并显式落定。"
                            className="rounded border border-amber-500/60 px-1 text-[10px] text-amber-700"
                          >
                            未配置·等同全部权限
                          </span>
                        )}
                        {u.permissionsState === "invalid" && (
                          <span
                            title="该账号的权限数据无法解析，已按无任何权限处理，请重新保存权限。"
                            className="rounded border border-red-500/60 px-1 text-[10px] text-red-600"
                          >
                            权限数据异常
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-ink-400">user</span>
                    )}
                  </span>

                  <span className="text-[12px] text-ink-400">
                    {u.isMainAdmin
                      ? `${(u.usedBytes / 1024 / 1024 / 1024).toFixed(2)} GB / 无限制`
                      : `${formatBytes(u.usedBytes)} / ${(u.quotaBytes / 1024 / 1024 / 1024).toFixed(0)} GB`}
                    <span className="block text-[11px] text-ink-400">
                      今日下载 {formatBytes(u.downloadUsedToday)}
                      {u.downloadQuotaBytes === null
                        ? "（不限）"
                        : ` / ${formatBytes(u.downloadQuotaBytes)}`}
                    </span>
                    <span className="block text-[11px] text-ink-400">
                      今日分享 {u.shareCreatedToday}
                      {u.shareCreateLimit === null
                        ? "（不限）"
                        : ` / ${u.shareCreateLimit}`}
                    </span>
                  </span>

                  <span className="text-[12px]">
                    {u.isBanned ? (
                      <span className="text-red-500">已封禁</span>
                    ) : (
                      <span className="text-green-600">正常</span>
                    )}
                  </span>

                  <div className="flex items-center gap-1.5">
                    {canWrite && (
                      <>
                        <button
                          onClick={() => run(u, isAdmin ? "demote" : "promote")}
                      disabled={busyId === u.id || locked}
                      title={locked ? "主管理员不可降级" : undefined}
                      className="h-7 px-2 rounded-md text-[12px] border transition disabled:opacity-40 disabled:cursor-not-allowed border-hairline text-ink-600 hover:bg-ink-50"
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
                    {/* 主管理员无限制，无调整按钮 */}
                    {!u.isMainAdmin && (
                      <button
                        onClick={() => openQuota(u)}
                        className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition"
                      >
                        调整配额
                      </button>
                    )}
                    {isMainAdminMe && !u.isMainAdmin && (
                      <button
                        onClick={() => openPerm(u)}
                        className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition"
                      >
                        权限
                      </button>
                    )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 调整配额弹窗 */}
      {quotaTarget && (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-black/20 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="glass-surface w-full max-w-sm rounded-2xl border border-hairline p-5"
          >
            <div className="flex items-center justify-between mb-4">
              <div className="text-[14px] font-medium text-ink-900">
                调整配额 · {quotaTarget.email}
              </div>
              <button
                onClick={() => setQuotaTarget(null)}
                className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition"
                aria-label="关闭"
              >
                <X className="size-4" strokeWidth={1.8} />
              </button>
            </div>
            <label className="block mb-1">
              <span className="text-[12px] text-ink-500">
                新配额（GB），当前已用 {formatBytes(quotaTarget.usedBytes)}
              </span>
              <input
                type="number"
                min={0}
                step={1}
                value={quotaGb}
                onChange={(e) => setQuotaGb(e.target.value)}
                className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
              />
            </label>
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => void saveQuota()}
                disabled={quotaBusy}
                className="flex-1 h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {quotaBusy && <Loader2 className="size-3.5 animate-spin" />}
                保存
              </button>
              <button
                onClick={() => setQuotaTarget(null)}
                className="h-9 px-4 rounded-md border border-hairline bg-white text-[13px] text-ink-700 hover:bg-ink-50 transition"
              >
                取消
              </button>
            </div>

            {/* 每日下载流量配额：与存储配额是两个独立维度，分开保存 */}
            <div className="mt-5 pt-4 border-t border-hairline">
              <div className="text-[13px] font-medium text-ink-900 mb-1">
                每日下载流量配额
              </div>
              <div className="text-[12px] text-ink-500 mb-2">
                按 UTC 日重置（与 B2 配额重置时刻对齐）。
                当日已下载 {formatBytes(quotaTarget.downloadUsedToday)}
                {quotaTarget.downloadQuotaBytes !== null && (
                  <>
                    {" "}
                    / 限额 {formatBytes(quotaTarget.downloadQuotaBytes)}
                  </>
                )}
                <span className="text-ink-400">
                  {" "}
                  （{quotaTarget.downloadUsageDay}）
                </span>
              </div>
              <label className="flex items-center gap-2 mb-2">
                <input
                  type="checkbox"
                  checked={dlQuotaUnlimited}
                  onChange={(e) => setDlQuotaUnlimited(e.target.checked)}
                  className="size-3.5"
                />
                <span className="text-[12px] text-ink-600">不限（默认）</span>
              </label>
              {!dlQuotaUnlimited && (
                <label className="block mb-1">
                  <span className="text-[12px] text-ink-500">
                    每日可下载（GB）
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={0.1}
                    value={dlQuotaGb}
                    onChange={(e) => setDlQuotaGb(e.target.value)}
                    className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
                  />
                </label>
              )}
              <button
                onClick={() => void saveDownloadQuota()}
                disabled={dlQuotaBusy}
                className="mt-3 w-full h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {dlQuotaBusy && <Loader2 className="size-3.5 animate-spin" />}
                保存下载配额
              </button>
            </div>

            {/* 每日分享创建上限：计数独立落表，删除/过期分享都不回收名额 */}
            <div className="mt-5 pt-4 border-t border-hairline">
              <div className="text-[13px] font-medium text-ink-900 mb-1">
                每日分享创建上限
              </div>
              <div className="text-[12px] text-ink-500 mb-2">
                按 UTC 日重置。当日已创建 {quotaTarget.shareCreatedToday} 个
                {quotaTarget.shareCreateLimit !== null && (
                  <> / 上限 {quotaTarget.shareCreateLimit} 个</>
                )}
                <span className="block text-ink-400">
                  删除或过期的分享不会归还当日名额
                </span>
              </div>
              <label className="flex items-center gap-2 mb-2">
                <input
                  type="checkbox"
                  checked={scLimitUnlimited}
                  onChange={(e) => setScLimitUnlimited(e.target.checked)}
                  className="size-3.5"
                />
                <span className="text-[12px] text-ink-600">不限（默认）</span>
              </label>
              {!scLimitUnlimited && (
                <label className="block mb-1">
                  <span className="text-[12px] text-ink-500">
                    每日最多创建（次；0 = 禁止创建）
                  </span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    value={scLimitValue}
                    onChange={(e) => setScLimitValue(e.target.value)}
                    className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
                  />
                </label>
              )}
              <button
                onClick={() => void saveShareLimit()}
                disabled={scLimitBusy}
                className="mt-3 w-full h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {scLimitBusy && <Loader2 className="size-3.5 animate-spin" />}
                保存分享上限
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {/* 权限设置弹窗（仅主管理员可见入口） */}
      {permTarget && (
        <div className="fixed inset-0 z-[60] grid place-items-center bg-black/20 backdrop-blur-sm">
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            className="glass-surface w-full max-w-sm rounded-2xl border border-hairline p-5"
          >
            <div className="flex items-center justify-between mb-4">
              <div className="text-[14px] font-medium text-ink-900">
                权限设置 · {permTarget.email}
              </div>
              <button
                onClick={() => setPermTarget(null)}
                className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition"
                aria-label="关闭"
              >
                <X className="size-4" strokeWidth={1.8} />
              </button>
            </div>
            <div className="space-y-3">
              {permTarget.permissionsState === "legacy-unset" && (
                <div className="rounded-md border border-amber-500/50 bg-amber-50/60 px-3 py-2 text-[12px] text-amber-800">
                  该账号的权限<b>从未配置过</b>，后端目前仍按「全部权限」对待。
                  下方勾选的是它<b>当前实际生效</b>的权限；保存后会按勾选显式落定。
                </div>
              )}
              {permTarget.permissionsState === "invalid" && (
                <div className="rounded-md border border-red-500/50 bg-red-50/60 px-3 py-2 text-[12px] text-red-700">
                  该账号的权限数据无法解析，后端已按「无任何权限」保守处理。
                  请保存一次以写入合法数据。
                </div>
              )}
              {PERMISSION_MODULES.map((mod) => (
                <div
                  key={mod.key}
                  className="px-3 py-2.5 rounded-md border border-hairline bg-white"
                >
                  <div className="text-[13px] font-medium text-ink-900 mb-2">
                    {mod.label}
                  </div>
                  <div className="flex gap-4">
                    {(
                      [
                        ["none", "无权限"],
                        ["read", "只读"],
                        ["write", "读写"],
                      ] as [ModuleLevel, string][]
                    ).map(([lv, label]) => (
                      <label
                        key={lv}
                        className="inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <input
                          type="radio"
                          name={`perm-${mod.key}`}
                          checked={permLevels[mod.key] === lv}
                          onChange={() =>
                            setPermLevels((prev) => ({ ...prev, [mod.key]: lv }))
                          }
                          className="size-3.5 accent-ink-900"
                        />
                        <span className="text-[12px] text-ink-600">{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
              <label className="flex items-center gap-2.5 h-9 px-3 rounded-md border border-hairline bg-white cursor-pointer">
                <input
                  type="checkbox"
                  checked={permWallpaper}
                  onChange={(e) => setPermWallpaper(e.target.checked)}
                  className="size-3.5 accent-ink-900"
                />
                <span className="text-[13px] text-ink-700">自定义壁纸权限</span>
                <span className="ml-auto text-[11px] text-ink-400">
                  use_custom_wallpaper
                </span>
              </label>
            </div>
            <p className="mt-3 text-[11px] text-ink-400">
              全站分享已改为主管理员专属，不在此分配；权限留空 = 旧版默认全权限（仅
              admin 角色）。改动需目标用户重新登录后生效。
            </p>
            <div className="flex gap-2 mt-4">
              <button
                onClick={() => void savePerm()}
                disabled={permBusy}
                className="flex-1 h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
              >
                {permBusy && <Loader2 className="size-3.5 animate-spin" />}
                保存权限
              </button>
              <button
                onClick={() => setPermTarget(null)}
                className="h-9 px-4 rounded-md border border-hairline bg-white text-[13px] text-ink-700 hover:bg-ink-50 transition"
              >
                取消
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </>
  );
}
