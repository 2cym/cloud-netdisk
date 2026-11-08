"use client";

import { useCallback, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { UploadCloud, X } from "lucide-react";
import { computeFileHash } from "@/lib/hash-client";

const CHUNK_SIZE = 5 * 1024 * 1024; // 5MB
const SMALL_FILE_LIMIT = 10 * 1024 * 1024; // 10MB 以下走单文件
const MAX_CONCURRENCY = 1; // 排错临时置 1，单线程稳定后再改回 3
const MAX_RETRY = 3;

type Job = {
  id: string;
  name: string;
  loaded: number;
  total: number;
  status: "pending" | "done" | "error" | "cancelled";
  mode: "single" | "multipart";
  phase: "hashing" | "uploading";
  instant?: boolean;
  error?: string;
};

export function UploadDropzone({
  parentId,
  onUploaded,
}: {
  parentId: string | null;
  onUploaded: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  const depth = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  // 取消标志：jobId -> boolean
  const cancelRef = useRef<Map<string, boolean>>(new Map());
  // 进行中的 XHR 实例：jobId -> XMLHttpRequest（用于真正中断 single 模式请求）
  const xhrRef = useRef<Map<string, XMLHttpRequest>>(new Map());

  const update = useCallback((id: string, patch: Partial<Job>) => {
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...patch } : j)));
  }, []);

  // ---------- 单文件上传（<10MB，XHR 有进度） ----------
  function uploadSingle(id: string, file: File, hash: string): Promise<void> {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhrRef.current.set(id, xhr);
      const q = new URLSearchParams({ name: file.name });
      if (parentId) q.set("parentId", parentId);
      if (hash) q.set("hash", hash);
      xhr.open("PUT", `/api/upload?${q.toString()}`);
      xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && !cancelRef.current.get(id)) {
          update(id, { loaded: ev.loaded });
        }
      };
      xhr.onload = () => {
        xhrRef.current.delete(id);
        if (xhr.status >= 200 && xhr.status < 300) {
          update(id, { status: "done", loaded: file.size });
        } else if (cancelRef.current.get(id)) {
          update(id, { status: "cancelled" });
        } else {
          let msg = "上传失败";
          try {
            const d = JSON.parse(xhr.responseText);
            if (d?.error) msg = d.error;
          } catch {}
          update(id, { status: "error", error: msg });
        }
        resolve();
      };
      xhr.onerror = () => {
        xhrRef.current.delete(id);
        if (cancelRef.current.get(id)) update(id, { status: "cancelled" });
        else update(id, { status: "error", error: "网络错误" });
        resolve();
      };
      xhr.onabort = () => {
        xhrRef.current.delete(id);
        update(id, { status: "cancelled" });
        resolve();
      };
      xhr.send(file);
    });
  }

  // ---------- 分片上传（>=10MB，并发3） ----------
  async function uploadMultipart(id: string, file: File, hash: string): Promise<void> {
    try {
      // 1. init
      const initRes = await fetch("/api/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
          parentId,
        }),
      });
      if (!initRes.ok) throw new Error("初始化分片失败");
      const { uploadId, key } = (await initRes.json()) as { uploadId: string; key: string };

      const totalParts = Math.ceil(file.size / CHUNK_SIZE);
      const etags: { PartNumber: number; ETag: string }[] = new Array(totalParts);
      let completed = 0;
      let aborted = false;

      async function uploadOnePart(partNumber: number, blob: Blob) {
        if (aborted || cancelRef.current.get(id)) return;
        for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
          try {
            if (cancelRef.current.get(id)) {
              aborted = true;
              return;
            }
            // size 显式放 query，规避 Workers 边缘不转发 Content-Length 导致 B2 报 411
            const q = new URLSearchParams({ key, uploadId, partNumber: String(partNumber), size: String(blob.size) });
            const res = await fetch(`/api/upload/part?${q.toString()}`, {
              method: "PUT",
              headers: { "Content-Type": "application/octet-stream" },
              body: blob,
            });
            if (!res.ok) throw new Error(`分片 ${partNumber} 失败(${res.status})`);
            const data = (await res.json()) as { etag: string };
            etags[partNumber - 1] = { PartNumber: partNumber, ETag: data.etag };
            completed += 1;
            update(id, { loaded: completed * CHUNK_SIZE });
            return;
          } catch (e) {
            if (cancelRef.current.get(id)) {
              aborted = true;
              return;
            }
            if (attempt === MAX_RETRY) throw e;
          }
        }
      }

      // 并发控制：最多 MAX_CONCURRENCY 个同时跑
      let index = 0;
      const workers = Array.from({ length: Math.min(MAX_CONCURRENCY, totalParts) }, async () => {
        while (index < totalParts && !aborted && !cancelRef.current.get(id)) {
          const cur = index;
          index += 1;
          const start = cur * CHUNK_SIZE;
          const end = Math.min(start + CHUNK_SIZE, file.size);
          await uploadOnePart(cur + 1, file.slice(start, end));
        }
      });
      await Promise.all(workers);

      if (cancelRef.current.get(id) || aborted) {
        update(id, { status: "cancelled" });
        // 尽力清理云端碎片
        try {
          await fetch("/api/upload/abort", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key, uploadId }),
          });
        } catch {}
        return;
      }

      // 校验所有分片都传完了
      for (let i = 0; i < totalParts; i++) {
        if (!etags[i]) throw new Error("存在未完成的分片");
      }

      // 2. complete
      const compRes = await fetch("/api/upload/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          key,
          uploadId,
          parts: etags.sort((a, b) => a.PartNumber - b.PartNumber),
          filename: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
          parentId,
          hash,
        }),
      });
      if (!compRes.ok) throw new Error("合并分片失败");
      update(id, { status: "done", loaded: file.size });
    } catch (err: any) {
      if (cancelRef.current.get(id)) {
        update(id, { status: "cancelled" });
      } else {
        update(id, { status: "error", error: err?.message || "上传失败" });
      }
    }
  }

  const uploadOne = async (file: File) => {
    const id = `${file.name}-${file.size}-${crypto.randomUUID()}`;
    const mode: Job["mode"] = file.size >= SMALL_FILE_LIMIT ? "multipart" : "single";
    cancelRef.current.set(id, false);
    setJobs((prev) => [
      ...prev,
      {
        id,
        name: file.name,
        loaded: 0,
        total: file.size,
        status: "pending",
        mode,
        phase: "hashing",
      },
    ]);

    // 1. Web Worker 计算 SHA-256（不阻塞主线程，分块读取）
    let hash = "";
    try {
      hash = await computeFileHash(file, (loaded) => {
        if (!cancelRef.current.get(id)) update(id, { loaded });
      });
    } catch {
      // 哈希失败不阻断上传，退化为普通上传（hash 为空，服务端不记录）
    }

    if (cancelRef.current.get(id)) {
      update(id, { status: "cancelled" });
      return;
    }

    // 2. 秒传校验：命中则直接插入记录并瞬间完成
    if (hash) {
      try {
        const res = await fetch("/api/upload/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            hash,
            name: file.name,
            size: file.size,
            mime: file.type || "application/octet-stream",
            parentId,
          }),
        });
        const data = (await res.json().catch(() => null)) as {
          exists?: boolean;
          error?: string;
        } | null;

        if (res.ok && data?.exists) {
          update(id, {
            status: "done",
            loaded: file.size,
            instant: true,
            phase: "uploading",
          });
          return;
        }
        if (!res.ok) {
          // 重名 / 配额不足属于确定性失败，直接提示，不再走上传
          if (data?.error === "name_exists" || res.status === 403) {
            update(id, {
              status: "error",
              error: data?.error === "name_exists" ? "同名文件已存在" : data?.error || "上传失败",
            });
            return;
          }
          // 其它错误忽略，继续正常上传兜底
        }
      } catch {
        // 校验接口异常：继续正常上传
      }
    }

    if (cancelRef.current.get(id)) {
      update(id, { status: "cancelled" });
      return;
    }

    // 3. 正常上传（进度条从 0 重新开始）
    update(id, { phase: "uploading", loaded: 0 });
    if (mode === "single") {
      return uploadSingle(id, file, hash);
    }
    return uploadMultipart(id, file, hash);
  };

  async function handleFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    await Promise.all(arr.map((f) => uploadOne(f)));
    onUploaded();
    setTimeout(() => {
      setJobs((prev) => prev.filter((j) => j.status === "error" || j.status === "cancelled" || j.status === "done"));
      setTimeout(() => setJobs([]), 600);
    }, 400);
  }

  function cancel(id: string) {
    cancelRef.current.set(id, true);
    // single 模式：真正中断 XHR 请求
    const xhr = xhrRef.current.get(id);
    if (xhr) {
      try { xhr.abort(); } catch {}
    }
  }

  return (
    <div className="pt-6">
      <motion.button
        whileTap={{ scale: 0.98 }}
        onClick={() => inputRef.current?.click()}
        className="w-full h-32 rounded-lg border border-dashed border-ink-200 bg-white/60 hover:bg-white hover:border-ink-300 transition-colors flex flex-col items-center justify-center gap-2"
      >
        <UploadCloud className="size-5 text-ink-400" strokeWidth={1.8} />
        <span className="text-[13px] text-ink-600">点击上传或拖拽文件到此处</span>
        <span className="text-[11px] text-ink-400">大文件自动分片，流式写入 B2</span>
      </motion.button>

      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          void handleFiles(e.target.files);
          e.currentTarget.value = "";
        }}
      />

      <div
        className="fixed inset-0 z-40"
        style={{ pointerEvents: "none" }}
      />
      <div
        className="fixed inset-0 z-[45]"
        style={{ pointerEvents: dragging ? "auto" : "none" }}
        onDragEnter={() => {
          depth.current += 1;
          setDragging(true);
        }}
        onDragLeave={() => {
          depth.current -= 1;
          if (depth.current <= 0) {
            depth.current = 0;
            setDragging(false);
          }
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDrop={(e) => {
          e.preventDefault();
          depth.current = 0;
          setDragging(false);
          void handleFiles(e.dataTransfer.files);
        }}
      />

      <AnimatePresence>
        {dragging && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-[#eaf2ff]/60 dark:bg-[#1a2332]/60 backdrop-blur-md grid place-items-center pointer-events-none"
          >
            <div className="text-[14px] text-ink-700">松开以上传</div>
          </motion.div>
        )}
      </AnimatePresence>

      {jobs.length > 0 && (
        <div className="mt-4 space-y-2">
          {jobs.map((j) => (
            <UploadProgress key={j.id} job={j} onCancel={() => cancel(j.id)} />
          ))}
        </div>
      )}
    </div>
  );
}

function UploadProgress({
  job,
  onCancel,
}: {
  job: Job;
  onCancel: () => void;
}) {
  const pct =
    job.total > 0 ? Math.min(100, Math.round((job.loaded / job.total) * 100)) : 0;

  return (
    <div className="px-1">
      <div className="flex items-center justify-between text-[11px] text-ink-400 mb-1">
        <span className="truncate max-w-[55%]">{job.name}</span>
        <span className="inline-flex items-center gap-2">
          {job.status === "pending" && (
            <button
              onClick={onCancel}
              className="inline-flex items-center gap-0.5 text-ink-400 hover:text-ink-700"
              aria-label="取消"
            >
              <X className="size-3" strokeWidth={1.8} /> 取消
            </button>
          )}
          <span>
            {job.status === "error"
              ? job.error || "失败"
              : job.status === "done"
                ? job.instant
                  ? "秒传完成"
                  : "完成"
                : job.status === "cancelled"
                  ? "已取消"
                  : job.phase === "hashing"
                    ? `校验中 ${pct}%`
                    : `${pct}%`}
          </span>
        </span>
      </div>
      <div className="h-1 rounded-full bg-ink-100 overflow-hidden">
        <motion.div
          className="h-full rounded-full bg-ink-800"
          initial={false}
          animate={{ width: `${pct}%` }}
          transition={{ type: "spring", stiffness: 60, damping: 18, mass: 0.6 }}
        />
      </div>
    </div>
  );
}