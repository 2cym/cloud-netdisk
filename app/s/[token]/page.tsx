"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { motion } from "framer-motion";
import { Download, Lock, FileText, Loader2 } from "lucide-react";
import { formatBytes } from "@/lib/utils";

type Meta = {
  id: string;
  name: string;
  size: number;
  mime: string | null;
  requiresPassword: boolean;
};

export default function PublicSharePage() {
  const { token } = useParams() as { token: string };
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`/api/s/${token}`, { cache: "no-store" })
      .then(async (r) => {
        if (r.ok) return r.json();
        // 区分「不存在 / 已过期 / 已达下载上限」，别一律报「失效」
        const body = (await r.json().catch(() => null)) as { error?: string } | null;
        if (body?.error === "share_expired") {
          setError("分享已过期");
          return null;
        }
        if (body?.error === "share_limit_reached") {
          setError("分享的下载次数已达上限");
          return null;
        }
        if (body?.error === "file_unavailable") {
          setError("文件已被删除或不可用");
          return null;
        }
        setError("分享不存在或已失效");
        return null;
      })
      .then((d) => {
        if (!d) return;
        setMeta(d as Meta);
        setUnlocked(!(d as Meta).requiresPassword);
      })
      .catch(() => setError("加载失败"));
  }, [token]);

  async function unlock() {
    setBusy(true);
    const res = await fetch(`/api/s/${token}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    setBusy(false);
    if (res.ok) {
      setUnlocked(true);
      setError(null);
    } else {
      setError("密码错误");
    }
  }

  if (error) {
    return (
      <main className="min-h-full flex items-center justify-center px-6">
        <div className="text-[13px] text-ink-500">{error}</div>
      </main>
    );
  }

  if (!meta) {
    return (
      <main className="min-h-full flex items-center justify-center px-6">
        <Loader2 className="size-4 animate-spin text-ink-300" />
      </main>
    );
  }

  return (
    <main className="min-h-full flex items-center justify-center px-6">
      <div className="w-full max-w-sm rounded-2xl border border-hairline bg-white p-6">
        <div className="mb-5">
          <div className="text-[13px] tracking-tight text-ink-500">Cloud · 分享</div>
        </div>

        <div className="flex items-center gap-3 mb-5">
          <div className="size-10 rounded-lg bg-ink-50 grid place-items-center">
            <FileText className="size-5 text-ink-500" strokeWidth={1.6} />
          </div>
          <div className="min-w-0">
            <div className="text-[14px] font-medium text-ink-900 truncate">{meta.name}</div>
            <div className="text-[12px] text-ink-400">{formatBytes(meta.size)}</div>
          </div>
        </div>

        {meta.requiresPassword && !unlocked && (
          <div className="mb-4">
            <label className="block">
              <span className="text-[12px] text-ink-500 inline-flex items-center gap-1">
                <Lock className="size-3" strokeWidth={1.8} /> 访问密码
              </span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && unlock()}
                className="mt-1 w-full h-10 rounded-md border border-hairline bg-white px-3 text-[14px] outline-none transition focus:border-ink-400"
              />
            </label>
            <motion.button
              whileTap={{ scale: 0.98 }}
              disabled={busy}
              onClick={unlock}
              className="mt-2 w-full h-9 rounded-md bg-ink-950 text-white text-[13px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
            >
              {busy && <Loader2 className="size-3.5 animate-spin" />}
              解锁
            </motion.button>
          </div>
        )}

        {(!meta.requiresPassword || unlocked) && (
          <motion.a
            whileTap={{ scale: 0.98 }}
            href={`/api/s/${token}/download`}
            download
            className="w-full h-10 rounded-md bg-ink-950 text-white text-[14px] font-medium transition hover:bg-ink-800 inline-flex items-center justify-center gap-2"
          >
            <Download className="size-4" strokeWidth={1.8} />
            下载
          </motion.a>
        )}
      </div>
    </main>
  );
}