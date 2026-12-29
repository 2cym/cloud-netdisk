"use client";

import { useEffect, useState } from "react";
import { Gauge } from "lucide-react";

/**
 * 我的每日下载配额徽标（消费 GET /api/me/download-quota）。
 *
 * 放在顶栏，让用户随时能看到「今天还能下多少」，
 * 而不是等到下载被 429 拒绝后才知道自己超额了。
 *
 * ## 为什么单独抽成组件
 *
 * 配额状态是**只读**的，且与具体页面无关（任何页面都能看到）。
 * 抽出来后：
 * - 顶栏只管渲染，不管取数；
 * - 取数逻辑（轮询间隔、错误降级、未登录跳过）只有一处；
 * - 静态护栏可以针对本文件断言「必须识别配额耗尽状态」。
 *
 * ## 取数策略
 *
 * - 组件挂载时取一次，之后每 60 秒轮询一次（配额是按天变化的，慢轮询足够）；
 * - **未登录直接不请求**（401 没有意义）；
 * - 请求失败**静默降级**为不显示徽标 —— 配额面板是辅助信息，
 *   取不到就不显示，绝不能因为它把顶栏搞崩。
 */
type QuotaState = {
  /** 配额字节数；null = 不限 */
  quotaBytes: number | null;
  /** 今日已用字节数 */
  usedToday: number;
  /** 剩余字节数；null = 不限或主管理员豁免 */
  remainingBytes: number | null;
  /** 主管理员豁免 */
  isExempt: boolean;
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function QuotaBadge() {
  const [state, setState] = useState<QuotaState | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        const res = await fetch("/api/me/download-quota", { cache: "no-store" });
        if (!res.ok) return; // 未登录 / 出错：静默不显示
        const data = (await res.json()) as {
          quotaBytes?: number | null;
          usedToday?: number;
          remainingBytes?: number | null;
          isExempt?: boolean;
        };
        if (cancelled) return;
        setState({
          quotaBytes: data.quotaBytes ?? null,
          usedToday: Number(data.usedToday ?? 0),
          remainingBytes: data.remainingBytes ?? null,
          isExempt: Boolean(data.isExempt),
        });
      } catch {
        // 网络错误：静默降级，不影响顶栏其它功能
      }
    }

    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (!state) return null;

  // 主管理员豁免：不限额，不显示（免得让管理员误以为自己被限额）
  if (state.isExempt) return null;

  // 未设限：不显示（没有上限就没有「还剩多少」可言）
  if (state.quotaBytes === null || state.remainingBytes === null) return null;

  const exhausted = state.remainingBytes <= 0;
  const nearly = !exhausted && state.remainingBytes < state.quotaBytes * 0.1;

  return (
    <span
      className={
        exhausted
          ? "hidden sm:inline-flex items-center gap-1 h-9 px-2.5 rounded-md border border-red-200 bg-red-50 text-[12px] text-red-700"
          : nearly
            ? "hidden sm:inline-flex items-center gap-1 h-9 px-2.5 rounded-md border border-amber-200 bg-amber-50 text-[12px] text-amber-700"
            : "hidden sm:inline-flex items-center gap-1 h-9 px-2.5 rounded-md border border-hairline bg-white text-[12px] text-ink-600"
      }
      title={`今日已用 ${formatBytes(state.usedToday)} / 配额 ${formatBytes(state.quotaBytes)}`}
    >
      <Gauge className="size-3.5" strokeWidth={1.8} />
      {exhausted ? "今日配额已用完" : `剩余 ${formatBytes(state.remainingBytes)}`}
    </span>
  );
}
