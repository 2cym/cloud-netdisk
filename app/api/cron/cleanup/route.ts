export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/lib/db";
import { runCleanup } from "@/lib/cron/cleanup";

/**
 * 定时清理入口。
 *
 * 为什么不用 Cloudflare Cron Trigger：
 * OpenNext 生成的 worker 入口只导出 fetch，没有 scheduled，
 * 在 wrangler.toml 里配 cron 会触发一个无人处理的事件。
 * 因此改为「外部定时器 + 带密钥的 HTTP 调用」，由 GitHub Actions 每天触发。
 */

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function handle(req: Request) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const expected = e.CRON_SECRET || process.env.CRON_SECRET;
  if (!expected) {
    return NextResponse.json(
      { error: "cron_secret_not_configured" },
      { status: 500 },
    );
  }

  const header = req.headers.get("authorization") ?? "";
  const bearer = header.replace(/^Bearer\s+/i, "").trim();
  const provided = bearer || new URL(req.url).searchParams.get("token") || "";

  if (!provided || !safeEqual(provided, expected)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const report = await runCleanup(e);
    return NextResponse.json({ ok: true, ...report });
  } catch (err) {
    console.error("[cron] cleanup failed", err);
    return NextResponse.json({ error: "cleanup_failed" }, { status: 500 });
  }
}

export async function GET(req: Request) {
  return handle(req);
}

export async function POST(req: Request) {
  return handle(req);
}
