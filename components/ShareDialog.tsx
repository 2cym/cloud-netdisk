"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import { Link2, Loader2, Check, Copy, Lock, X, Clock, Download } from "lucide-react";
import { useSession } from "next-auth/react";
import { isMainAdmin } from "@/lib/roles";

/** 有效期预设（小时）：0 = 永久 */
const EXPIRY_PRESETS = [
  { label: "1 小时", hours: 1 },
  { label: "1 天", hours: 24 },
  { label: "7 天", hours: 168 },
  { label: "30 天", hours: 720 },
  { label: "永久", hours: 0 },
] as const;

export function ShareDialog({
  fileId,
  onClose,
}: {
  fileId: string;
  onClose: () => void;
}) {
  const { data: sessionData } = useSession();
  const isMainAdminMe = isMainAdmin(sessionData?.user?.email);
  const [url, setUrl] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [customToken, setCustomToken] = useState("");
  // 默认「永久」：与改动前的行为一致，不静默改变用户既有预期
  const [expiryHours, setExpiryHours] = useState<number>(0);
  const [maxDownloads, setMaxDownloads] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  async function create() {
    setBusy(true);
    setError(null);
    const maxRaw = maxDownloads.trim();
    const max = maxRaw === "" ? null : Number(maxRaw);
    if (max !== null && (!Number.isFinite(max) || max < 0)) {
      setBusy(false);
      setError("下载次数上限必须是非负整数");
      return;
    }
    const res = await fetch("/api/shares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId,
        password: password.trim() || undefined,
        // 仅主管理员可携带自定义短链（后端二次强校验）
        customToken: isMainAdminMe && customToken.trim() ? customToken.trim() : undefined,
        // 有效期（0 = 永久）与下载次数上限（省略 = 不限）
        expiresInHours: expiryHours,
        maxDownloads: max === null ? undefined : Math.floor(max),
      }),
    });
    const data = (await res.json().catch(() => null)) as
      | { url?: string; error?: string }
      | null;
    setBusy(false);
    if (!res.ok || !data?.url) {
      const code = data?.error;
      setError(
        code === "folder_not_shareable"
          ? "文件夹不能分享"
          : code === "invalid_expiry"
            ? "有效期取值不合法"
            : code === "invalid_max_downloads"
              ? "下载次数上限取值不合法"
              : code === "share_create_limit_exceeded"
                ? "今日分享创建次数已达上限，次日（UTC 00:00）恢复"
                : "创建分享失败",
      );
      return;
    }
    setUrl(new URL(data.url, window.location.origin).toString());
  }

  async function copy() {
    if (!url) return;
    await navigator.clipboard.writeText(url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/20 backdrop-blur-sm">
      <motion.div
        initial={{ opacity: 0, scale: 0.96, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        className="glass-surface w-full max-w-sm rounded-2xl border border-hairline p-5"
      >
        <div className="flex items-center justify-between mb-4">
          <div className="text-[14px] font-medium text-ink-900">分享文件</div>
          <motion.button
            whileTap={{ scale: 0.96 }}
            onClick={onClose}
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition"
            aria-label="关闭"
          >
            <X className="size-4" strokeWidth={1.8} />
          </motion.button>
        </div>

        {!url ? (
          <div className="space-y-3">
            <label className="block">
              <span className="text-[12px] text-ink-500 inline-flex items-center gap-1">
                <Lock className="size-3" strokeWidth={1.8} /> 访问密码（可选）
              </span>
              <input
                type="text"
                autoComplete="off"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="留空则无需密码"
                className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
              />
            </label>
            {/* 自定义短链接：仅主管理员可见 */}
            {isMainAdminMe && (
              <label className="block">
                <span className="text-[12px] text-ink-500 inline-flex items-center gap-1">
                  <Link2 className="size-3" strokeWidth={1.8} /> 自定义短链接（可选，仅主管理员）
                </span>
                <input
                  type="text"
                  autoComplete="off"
                  value={customToken}
                  onChange={(e) =>
                    setCustomToken(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))
                  }
                  placeholder="如 my-file（小写字母/数字/横线）"
                  className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
                />
              </label>
            )}
            {/* 有效期与下载次数上限：防止一个永久链接无限消耗所有者的下载额度 */}
            <label className="block">
              <span className="text-[12px] text-ink-500 inline-flex items-center gap-1">
                <Clock className="size-3" strokeWidth={1.8} /> 有效期
              </span>
              <select
                value={expiryHours}
                onChange={(e) => setExpiryHours(Number(e.target.value))}
                className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
              >
                {EXPIRY_PRESETS.map((p) => (
                  <option key={p.hours} value={p.hours}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[12px] text-ink-500 inline-flex items-center gap-1">
                <Download className="size-3" strokeWidth={1.8} /> 下载次数上限（留空 = 不限）
              </span>
              <input
                type="number"
                min={1}
                step={1}
                value={maxDownloads}
                onChange={(e) => setMaxDownloads(e.target.value)}
                placeholder="例如 10"
                className="mt-1 w-full h-9 rounded-md border border-hairline bg-white px-3 text-[13px] outline-none transition focus:border-ink-400"
              />
            </label>
            {error && <div className="text-[12px] text-ink-600">{error}</div>}
            <motion.button
              whileTap={{ scale: 0.98 }}
              disabled={busy}
              onClick={create}
              className="w-full h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
            >
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              生成链接
            </motion.button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-md border border-hairline bg-ink-50/50 px-3 py-2">
              <Link2 className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
              <span className="text-[12px] text-ink-700 truncate">{url}</span>
            </div>
            <motion.button
              whileTap={{ scale: 0.98 }}
              onClick={copy}
              className="w-full h-9 rounded-md border border-hairline bg-white text-[13px] text-ink-700 hover:bg-ink-50 transition inline-flex items-center justify-center gap-2"
            >
              {copied ? (
                <>
                  <Check className="size-3.5" strokeWidth={1.8} /> 已复制
                </>
              ) : (
                <>
                  <Copy className="size-3.5" strokeWidth={1.8} /> 复制链接
                </>
              )}
            </motion.button>
          </div>
        )}
      </motion.div>
    </div>
  );
}