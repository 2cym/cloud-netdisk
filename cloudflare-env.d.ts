/// <reference types="@cloudflare/workers-types" />

// Worker 运行时实际注入的绑定与 secrets（与 lib/db.ts 的 Env 保持一致）
declare global {
  interface Env {
    DB: D1Database;
    AUTH_SECRET: string;
    B2_ENDPOINT: string;
    B2_REGION: string;
    B2_ACCESS_KEY_ID: string;
    B2_SECRET_ACCESS_KEY: string;
    B2_BUCKET_NAME: string;
  }
}

export {};
