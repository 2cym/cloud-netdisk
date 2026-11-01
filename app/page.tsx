"use client";

import { Suspense, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";

function LoginForm() {
  const params = useSearchParams();
  const callbackUrl = params.get("callbackUrl") || "/drive";
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const res = await signIn("credentials", { email, password, redirect: false });
    setPending(false);
    if (res?.error) {
      setError("邮箱或密码错误");
      return;
    }
    window.location.href = callbackUrl;
  }

  return (
    <main className="min-h-full flex items-center justify-center px-6">
      <div className="w-full max-w-sm">
        <div className="mb-10">
          <div className="text-[13px] tracking-tight text-ink-500">Cloud</div>
          <h1 className="mt-2 text-2xl font-medium tracking-tight text-ink-950">登录</h1>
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
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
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

          <motion.button
            whileTap={{ scale: 0.98 }}
            disabled={pending}
            type="submit"
            className="mt-2 w-full h-10 rounded-md bg-ink-950 text-white text-[14px] font-medium transition hover:bg-ink-800 disabled:opacity-60 inline-flex items-center justify-center gap-2"
          >
            {pending && <Loader2 className="size-4 animate-spin" />}
            登录
          </motion.button>
        </form>

        <p className="mt-5 text-center text-[13px] text-ink-500">
          还没有账号？{" "}
          <a href="/register" className="text-ink-950 font-medium hover:underline">
            注册
          </a>
        </p>
      </div>
    </main>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={null}>
      <LoginForm />
    </Suspense>
  );
}