"use client";

import { useCallback, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { UploadCloud } from "lucide-react";

type Job = {
  id: string;
  name: string;
  loaded: number;
  total: number;
  status: "pending" | "done" | "error";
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

  const update = useCallback((id: string, patch: Partial<Job>) => {
    setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, ...patch } : j)));
  }, []);

  const uploadOne = useCallback(
    (file: File) =>
      new Promise<void>((resolve) => {
        const id = `${file.name}-${file.size}-${crypto.randomUUID()}`;
        setJobs((prev) => [
          ...prev,
          { id, name: file.name, loaded: 0, total: file.size, status: "pending" },
        ]);

        const xhr = new XMLHttpRequest();
        const q = new URLSearchParams({ name: file.name });
        if (parentId) q.set("parentId", parentId);
        xhr.open("PUT", `/api/upload?${q.toString()}`);
        xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            update(id, { loaded: ev.loaded });
          }
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            update(id, { status: "done", loaded: file.size });
            resolve();
          } else {
            update(id, { status: "error" });
            resolve();
          }
        };
        xhr.onerror = () => {
          update(id, { status: "error" });
          resolve();
        };
        xhr.send(file);
      }),
    [parentId, update],
  );

  async function handleFiles(list: FileList | null) {
    if (!list || list.length === 0) return;
    const arr = Array.from(list);
    await Promise.all(arr.map((f) => uploadOne(f)));
    onUploaded();
    setTimeout(() => setJobs([]), 1200);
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
        <span className="text-[11px] text-ink-400">单文件流式写入 B2</span>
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
            className="fixed inset-0 z-50 bg-[#eaf2ff]/60 backdrop-blur-md grid place-items-center pointer-events-none"
          >
            <div className="text-[14px] text-ink-700">松开以上传</div>
          </motion.div>
        )}
      </AnimatePresence>

      {jobs.length > 0 && (
        <div className="mt-4 space-y-2">
          {jobs.map((j) => (
            <UploadProgress key={j.id} job={j} />
          ))}
        </div>
      )}
    </div>
  );
}

function UploadProgress({ job }: { job: Job }) {
  const pct = job.total > 0 ? Math.min(100, (job.loaded / job.total) * 100) : 0;
  return (
    <div className="px-1">
      <div className="flex items-center justify-between text-[11px] text-ink-400 mb-1">
        <span className="truncate max-w-[60%]">{job.name}</span>
        <span>
          {job.status === "error" ? "失败" : job.status === "done" ? "完成" : `${Math.round(pct)}%`}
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
