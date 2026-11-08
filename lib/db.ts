import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/drizzle/schema";

export type Env = {
  DB: D1Database;
  AUTH_SECRET: string;
  // Backblaze B2 (S3 兼容) 配置，作为 Worker secrets / vars 注入
  B2_ENDPOINT: string;
  B2_REGION: string;
  B2_ACCESS_KEY_ID: string;
  B2_SECRET_ACCESS_KEY: string;
  B2_BUCKET_NAME: string;
  // 定时清理接口的共享密钥（wrangler secret 注入）
  CRON_SECRET?: string;
};

export function getDb(env: Env) {
  return drizzle(env.DB, { schema });
}

export type Db = ReturnType<typeof getDb>;
