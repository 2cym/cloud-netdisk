"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { FolderUp, UploadCloud, X } from "lucide-react";
import { computeFileHash } from "@/lib/hash-client";
import { canThumbnail, generateThumbnail, uploadThumbnail } from "@/lib/thumbnail";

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

/** 待上传条目：file 本体 + 相对根目录的路径（含文件名） */
type Collected = { file: File; relativePath: string };

/**
 * 递归展开拖入的目录条目。
 * 注意：readEntries 每次最多返回 100 项，必须循环调用直到返回空数组，
 * 否则超过 100 个文件的目录会被静默截断。
 */
async function readDirectoryRecursive(
  entry: FileSystemEntry,
  pathPrefix: string,
): Promise<Collected[]> {
  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntry;
    const file = await new Promise<File>((resolve, reject) => {
      fileEntry.file(resolve, reject);
    });
    return [{ file, relativePath: `${pathPrefix}${entry.name}` }];
  }

  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const prefix = `${pathPrefix}${entry.name}/`;
    const out: Collected[] = [];

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => {
        reader.readEntries(resolve, reject);
      });
      if (batch.length === 0) break;
      for (const child of batch) {
        out.push(...(await readDirectoryRecursive(child, prefix)));
      }
    }
    return out;
  }

  return [];
}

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
  // 相对目录路径 → 云端文件夹 id（"a/b" → folderId），避免逐文件重复查询
  const folderMapRef = useRef<Map<string, string>>(new Map());
  const dirInputRef = useRef<HTMLInputElement>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // 切换当前目录后，缓存的 folderId 不再有效
  useEffect(() => {
    folderMapRef.current.clear();
  }, [parentId]);

  const clearToast = useCallback(() => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    setToast(null);
  }, []);

  const showToast = useCallback((text: string, ms = 2400) => {
    setToast(text);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);

  const update = useCallback((id: string, patch: Partial<Job>) => {
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...patch } : j)));
  }, []);

  // ---------- 单文件上传（<10MB，XHR 有进度） ----------
  function uploadSingle(
    id: string,
    file: File,
    hash: string,
    targetParentId: string | null,
  ): Promise<string | null> {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      let createdId: string | null = null;
      xhrRef.current.set(id, xhr);
      const q = new URLSearchParams({ name: file.name });
      if (targetParentId) q.set("parentId", targetParentId);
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
          try {
            createdId = (JSON.parse(xhr.responseText) as { id?: string }).id ?? null;
          } catch {
            createdId = null;
          }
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
        resolve(createdId);
      };
      xhr.onerror = () => {
        xhrRef.current.delete(id);
        if (cancelRef.current.get(id)) update(id, { status: "cancelled" });
        else update(id, { status: "error", error: "网络错误" });
        resolve(null);
      };
      xhr.onabort = () => {
        xhrRef.current.delete(id);
        update(id, { status: "cancelled" });
        resolve(null);
      };
      xhr.send(file);
    });
  }

  // ---------- 分片上传（>=10MB，并发3） ----------
  async function uploadMultipart(
    id: string,
    file: File,
    hash: string,
    targetParentId: string | null,
  ): Promise<string | null> {
    try {
      // 1. init
      const initRes = await fetch("/api/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
          parentId: targetParentId,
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
        return null;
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
          parentId: targetParentId,
          hash,
        }),
      });
      if (!compRes.ok) throw new Error("合并分片失败");
      const compData = (await compRes.json().catch(() => null)) as {
        id?: string;
      } | null;
      update(id, { status: "done", loaded: file.size });
      return compData?.id ?? null;
    } catch (err: any) {
      if (cancelRef.current.get(id)) {
        update(id, { status: "cancelled" });
      } else {
        update(id, { status: "error", error: err?.message || "上传失败" });
      }
      return null;
    }
  }

  const uploadOne = async (
    file: File,
    targetParentId: string | null,
    relativePath?: string,
  ) => {
    const id = `${relativePath ?? file.name}-${file.size}-${crypto.randomUUID()}`;
    const mode: Job["mode"] = file.size >= SMALL_FILE_LIMIT ? "multipart" : "single";
    cancelRef.current.set(id, false);
    setJobs((prev) => [
      ...prev,
      {
        id,
        name: relativePath ?? file.name,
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
            parentId: targetParentId,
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
    const createdId =
      mode === "single"
        ? await uploadSingle(id, file, hash, targetParentId)
        : await uploadMultipart(id, file, hash, targetParentId);

    // 4. 图片/视频：前端 Canvas 生成缩略图并作为独立小对象上传
    if (createdId && canThumbnail(file.type)) {
      const blob = await generateThumbnail(file);
      if (blob) await uploadThumbnail(createdId, blob);
    }
  };

  function finishJobs() {
    onUploaded();
    setTimeout(() => {
      setJobs((prev) =>
        prev.filter(
          (j) => j.status === "error" || j.status === "cancelled" || j.status === "done",
        ),
      );
      setTimeout(() => setJobs([]), 600);
    }, 400);
  }

  /**
   * 逐级确保云端存在对应目录，返回最末级文件夹 id。
   * 目录已存在时复用（先查同级列表），避免重复创建同名文件夹。
   */
  async function ensureFolders(dirPath: string): Promise<string | null> {
    if (!dirPath) return parentId;
    const segments = dirPath.split("/").filter(Boolean);
    let cur = parentId;
    let acc = "";

    for (const seg of segments) {
      acc = acc ? `${acc}/${seg}` : seg;
      const cached = folderMapRef.current.get(acc);
      if (cached) {
        cur = cached;
        continue;
      }

      let found: string | null = null;
      try {
        const qs = cur ? `?parentId=${encodeURIComponent(cur)}` : "";
        const res = await fetch(`/api/files${qs}`, { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as {
            files?: { id: string; name: string; isFolder: boolean }[];
          };
          const hit = (data.files ?? []).find(
            (f) => f.isFolder && f.name === seg,
          );
          if (hit) found = hit.id;
        }
      } catch {
        // 查询失败按不存在处理，走创建分支
      }

      if (!found) {
        try {
          const cr = await fetch("/api/files", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: seg, parentId: cur, isFolder: true }),
          });
          if (!cr.ok) return null;
          const d = (await cr.json()) as { id?: string };
          if (!d.id) return null;
          found = d.id;
        } catch {
          return null;
        }
      }

      folderMapRef.current.set(acc, found);
      cur = found;
    }

    return cur;
  }

  /** 先串行把目录建好（避免并发创建同名目录），再并发上传文件 */
  async function uploadCollected(list: Collected[]) {
    if (list.length === 0) return;

    const dirs = new Set<string>();
    for (const item of list) {
      const parts = item.relativePath.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i += 1) {
        dirs.add(parts.slice(0, i).join("/"));
      }
    }

    if (dirs.size > 0) {
      showToast(`正在创建 ${dirs.size} 个文件夹…`, 60000);
      // 浅层优先，保证父目录先建好
      const ordered = [...dirs].sort(
        (a, b) => a.split("/").length - b.split("/").length,
      );
      for (const dir of ordered) {
        if ((await ensureFolders(dir)) === null) {
          showToast("部分文件夹创建失败，已中止本次上传");
          return;
        }
      }
      showToast(`文件夹已就绪（${dirs.size} 个）`);
      window.dispatchEvent(new Event("folders:refresh"));
    } else {
      clearToast();
    }

    // 限制 3 个并发：整目录上传动辄上百文件，全部同时发起会打满浏览器连接数
    const queue = list.map((item) => {
      const dir = item.relativePath.split("/").slice(0, -1).join("/");
      const target = dir ? folderMapRef.current.get(dir) ?? null : parentId;
      return () => uploadOne(item.file, target, item.relativePath);
    });

    let cursor = 0;
    const workers = Array.from({ length: Math.min(3, queue.length) }, async () => {
      while (cursor < queue.length) {
        const index = cursor;
        cursor += 1;
        await queue[index]();
      }
    });
    await Promise.all(workers);
  }

  async function handleFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    const collected: Collected[] = Array.from(list).map((f) => ({
      file: f,
      // 目录选择器已给出相对路径，普通多选则退化为文件名
      relativePath:
        (f as File & { webkitRelativePath?: string }).webkitRelativePath ||
        f.name,
    }));
    await uploadCollected(collected);
    finishJobs();
  }

  async function handleDrop(dt: DataTransfer) {
    const entries: FileSystemEntry[] = [];
    // webkitGetAsEntry 必须同步调用：事件结束后 DataTransferItem 立即失效
    for (const item of Array.from(dt.items ?? [])) {
      if (item.kind !== "file") continue;
      const getEntry = (
        item as DataTransferItem & {
          webkitGetAsEntry?: () => FileSystemEntry | null;
        }
      ).webkitGetAsEntry;
      const entry = getEntry?.();
      if (entry) entries.push(entry);
    }

    // 浏览器不支持目录条目 API：回退为只处理顶层文件
    if (entries.length === 0) {
      await handleFiles(dt.files);
      return;
    }

    showToast("正在读取文件夹…", 60000);
    const collected: Collected[] = [];
    for (const entry of entries) {
      collected.push(...(await readDirectoryRecursive(entry, "")));
    }

    if (collected.length === 0) {
      showToast("文件夹为空或读取失败");
      return;
    }

    await uploadCollected(collected);
    finishJobs();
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
        <span className="text-[11px] text-ink-400">
          支持拖入整个文件夹，自动保留目录结构
        </span>
      </motion.button>

      <div className="mt-2 flex items-center justify-end">
        <button
          type="button"
          onClick={() => dirInputRef.current?.click()}
          className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-md text-[12px] text-ink-500 hover:text-ink-800 hover:bg-ink-50 transition"
        >
          <FolderUp className="size-3.5" strokeWidth={1.8} />
          选择文件夹
        </button>
      </div>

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

      {/* 目录选择：webkitdirectory 让浏览器递归收集并给出 webkitRelativePath */}
      <input
        ref={dirInputRef}
        type="file"
        hidden
        {...({
          webkitdirectory: "",
          directory: "",
        } as unknown as React.InputHTMLAttributes<HTMLInputElement>)}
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
          void handleDrop(e.dataTransfer);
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

      {/* 轻量 Toast：仅用于文件夹创建进度提示 */}
      <AnimatePresence>
        {toast && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            className="fixed left-1/2 -translate-x-1/2 bottom-8 z-[70] px-3.5 h-9 inline-flex items-center rounded-full bg-ink-900 text-white text-[12px] shadow-lg"
          >
            {toast}
          </motion.div>
        )}
      </AnimatePresence>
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