// app/api/auth/[...nextauth]/route.ts
export const dynamic = "force-dynamic"; // 关键修复：强制此路由为动态
export const runtime = "nodejs";
export const runtime = "nodejs";
import { createAuth } from "@/lib/auth";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Env } from "@/lib/db";
import type { NextRequest } from "next/server";

// 删掉这一行：export const runtime = "edge";

async function resolveEnv(): Promise<Env> {
  const { env } = await getCloudflareContext({ async: true });
  return env as unknown as Env;
}

export async function GET(req: NextRequest) {
  const env = await resolveEnv();
  const { handlers } = createAuth(env);
  return handlers.GET(req as never);
}

export async function POST(req: NextRequest) {
  const env = await resolveEnv();
  const { handlers } = createAuth(env);
  return handlers.POST(req as never);
}