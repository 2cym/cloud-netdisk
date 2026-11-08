"use client";

/**
 * 前端文件哈希工具。
 * 首选 Web Worker（module worker + 增量 SHA-256），不阻塞主线程；
 * Worker 不可用（CSP 限制 / 老浏览器）时降级到 crypto.subtle 一次性摘要。
 */

type PendingEntry = {
  resolve: (hash: string) => void;
  reject: (err: Error) => void;
  onProgress?: (loaded: number, total: number) => void;
};

let worker: Worker | null = null;
let workerUnavailable = false;
let seq = 0;
const pending = new Map<string, PendingEntry>();

function ensureWorker(): Worker | null {
  if (typeof window === "undefined" || workerUnavailable) return null;
  if (worker) return worker;

  try {
    worker = new Worker("/hash-worker.js", { type: "module" });
  } catch {
    workerUnavailable = true;
    return null;
  }

  worker.onmessage = (event: MessageEvent) => {
    const data = event.data as {
      type: "progress" | "done" | "error";
      id: string;
      loaded?: number;
      total?: number;
      hash?: string;
      message?: string;
    };
    const entry = pending.get(data.id);
    if (!entry) return;

    if (data.type === "progress") {
      entry.onProgress?.(data.loaded ?? 0, data.total ?? 0);
      return;
    }
    pending.delete(data.id);
    if (data.type === "done" && data.hash) {
      entry.resolve(data.hash);
    } else {
      entry.reject(new Error(data.message || "hash_failed"));
    }
  };

  worker.onerror = () => {
    // Worker 脚本加载失败：拒绝当前所有任务，后续一律走降级路径
    workerUnavailable = true;
    for (const [id, entry] of pending) {
      entry.reject(new Error("hash_worker_error"));
      pending.delete(id);
    }
    try {
      worker?.terminate();
    } catch {}
    worker = null;
  };

  return worker;
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function fallbackHash(
  file: File,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  const buf = await file.arrayBuffer();
  onProgress?.(file.size, file.size);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return toHex(new Uint8Array(digest));
}

/** 计算文件 SHA-256（小写十六进制 64 位） */
export async function computeFileHash(
  file: File,
  onProgress?: (loaded: number, total: number) => void,
): Promise<string> {
  const w = ensureWorker();
  if (!w) return fallbackHash(file, onProgress);

  const id = `h${++seq}`;
  return new Promise<string>((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress });
    w.postMessage({ id, file });
  });
}
