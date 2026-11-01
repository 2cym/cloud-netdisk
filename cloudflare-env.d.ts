/// <reference types="@cloudflare/workers-types" />

declare global {
  interface Env {
    DB: D1Database;
    BUCKET: R2Bucket;
    AUTH_SECRET: string;
  }
}

export {};
