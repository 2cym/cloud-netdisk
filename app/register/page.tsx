"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { Loader2, Check } from "lucide-react";

export default function RegisterPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const res = await fetch("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, inviteCode }),
    });
    setPending(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      const map: Record<string, string> = {
        email_exists: "该邮箱已注册，请直接登录",
        email_password_required: "请填写邮箱和密码",
        invalid_invite: "邀请码错误，禁止注册",
        bad_json: "请求格式错误",
      };
      setError(map[data?.error ?? ""] ?? "注册失败，请重试");
      return;
    }
    setOk(true);
    setTimeout(() => router.push("/"), 1200);
  }

  return (
    <main className="min-h-full flex items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <div className="mb-10">
          <div className="text-[13px] tracking-tight text-ink-500">Cloud</div>
          <h1 className="mt-2 text-2xl font-medium tracking-tight text-ink-950">注册</h1>
        </div>

        <form onSubmit={onSubmit} className="space-y-3">
          <label className="block">
            <span className="text-[12px] text-ink-500">邮箱</span>
            <input
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full h-10 rounded-md border border-hairline bg-white px-3 text-[14px] outline-none transition focus:border-ink-400"
            />
          </label>

          <label className="block">
            <span className="text-[12px] text-ink-500">密码</span>
            <input
              type="password"
              autoComplete="new-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="mt-1 w-full h-10 rounded-md border border-hairline bg-white px-3 text-[14px] outline-none transition focus:border-ink-400"
            />
          </label>

          <label className="block">
            <span className="text-[12px] text-ink-500">邀请码</span>
            <input
              type="text"
              autoComplete="off"
              required
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              className="mt-1 w-full h-10 rounded-md border border-hairline bg-white px-3 text-[14px] outline-none transition focus:border-ink-400"
            />
          </label>

          {error && (
            <motion.p
              initial={{ opacity: 0, y: -2 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-[12px] text-ink-600"
            >
              {error}
            </motion.p>
          )}

          {ok && (
            <motion.p
              initial={{ opacity: 0, y: -2 }}
              animate={{ opacity: 1, y: 0 }}
              className="text-[12px] text-ink-700 inline-flex items-center gap-1.5"
            >
              <Check className="size-3.5" strokeWidth={2} />
              注册成功，即将跳转登录
            </motion.p>
          )}

          <motion.button
            whileTap={{ scale: 0.98 }}
            disabled={pending || ok}
            type="submit"
            className="mt-2 w-full h-10 rounded-md bg-ink-950 text-white text-[14px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
          >
            {pending && <Loader2 className="size-4 animate-spin" />}
            创建账号
          </motion.button>
        </form>

        <p className="mt-5 text-center text-[13px] text-ink-500">
          已有账号？{" "}
          <a href="/" className="text-ink-950 font-medium hover:underline">
            登录
          </a>
        </p>
      </div>
    </main>
  );
}