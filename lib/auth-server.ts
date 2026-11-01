import { getCloudflareContext } from "@opennextjs/cloudflare";
import { createAuth } from "@/lib/auth";
import type { Env } from "@/lib/db";

export async function getEnv(): Promise<Env> {
  const { env } = await getCloudflareContext({ async: true });
  return env as unknown as Env;
}

export async function getAuth() {
  return createAuth(await getEnv());
}

export async function auth() {
  const { auth: fn } = await getAuth();
  return fn();
}
