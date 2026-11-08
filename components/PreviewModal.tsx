"use client";

import { useEffect, useState } from "react";
import {
  Download,
  FileQuestion,
  Loader2,
  X,
} from "lucide-react";
import { formatBytes } from "@/lib/utils";

export type PreviewFile = {
  id: string;
  name: string;
  mime: string | null;
  size: number;
};

type Kind = "image" | "video" | "audio" | "pdf" | "text" | "other";

const TEXT_EXT = new Set([
  "txt", "md", "markdown", "log", "csv", "tsv", "json", "yml", "yaml",
  "xml", "ini", "conf", "env", "ts", "tsx", "js", "jsx", "css", "scss",
  "py", "go", "rs", "java", "c", "h", "cpp", "sh", "sql",
]);

function detectKind(mime: string | null, name: string): Kind {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";

  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m === "application/pdf" || ext === "pdf") return "pdf";
  if (m.startsWith("text/") || TEXT_EXT.has(ext)) return "text";
  return "other";
}

export function PreviewModal({
  file,
  onClose,
}: {
  file: PreviewFile;
  onClose: () => void;
}) {
  const url = `/api/preview/${file.id}`;
  const kind = detectKind(file.mime, file.name);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
    };
  }, [onClose]);

  // 切换文件时重置状态
  useEffect(() => {
    setFailed(false);
    setLoading(true);
  }, [file.id]);

  return (
    <div
      className="fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm flex flex-col"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${file.name}`}
    >
      {/* 顶栏 */}
      <div
        className="h-14 px-4 flex items-center gap-3 text-white/90 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px]">{file.name}</div>
          <div className="text-[11px] text-white/50">{formatBytes(file.size)}</div>
        </div>
        <a
          href={`/api/download/${file.id}`}
          download
          className="h-8 px-2.5 sm:px-3 inline-flex items-center gap-1.5 rounded-md text-[12px] bg-white/10 hover:bg-white/20 transition shrink-0"
        >
          <Download className="size-3.5" strokeWidth={1.8} />
          <span className="hidden sm:inline">下载</span>
        </a>
        <button
          onClick={onClose}
          className="size-8 grid place-items-center rounded-md bg-white/10 hover:bg-white/20 transition"
          aria-label="关闭预览"
        >
          <X className="size-4" strokeWidth={1.8} />
        </button>
      </div>

      {/* 内容区 */}
      <div
        className="flex-1 min-h-0 px-4 pb-4 flex items-center justify-center"
        onClick={(e) => e.stopPropagation()}
      >
        {kind === "other" || failed ? (
          <div className="text-center text-white/70">
            <FileQuestion className="size-8 mx-auto mb-3" strokeWidth={1.5} />
            <div className="text-[13px] mb-1">该类型暂不支持在线预览</div>
            <div className="text-[12px] text-white/40 mb-4">
              可下载后用本地应用打开
            </div>
            <a
              href={`/api/download/${file.id}`}
              download
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-md bg-white text-black text-[12px] hover:bg-white/90 transition"
            >
              <Download className="size-3.5" strokeWidth={1.8} />
              下载文件
            </a>
          </div>
        ) : (
          <div className="relative w-full h-full flex items-center justify-center">
            {loading && (
              <div className="absolute inset-0 grid place-items-center pointer-events-none">
                <Loader2 className="size-5 animate-spin text-white/50" />
              </div>
            )}

            {kind === "image" && (
              <img
                src={url}
                alt={file.name}
                className="max-w-full max-h-full object-contain rounded-md"
                onLoad={() => setLoading(false)}
                onError={() => {
                  setLoading(false);
                  setFailed(true);
                }}
              />
            )}

            {kind === "video" && (
              <video
                src={url}
                controls
                autoPlay
                playsInline
                className="max-w-full max-h-full rounded-md bg-black"
                onLoadedData={() => setLoading(false)}
                onError={() => {
                  setLoading(false);
                  setFailed(true);
                }}
              />
            )}

            {kind === "audio" && (
              <div className="w-full max-w-[420px] rounded-xl bg-white/10 p-5">
                <div className="text-[13px] text-white/80 mb-4 truncate">
                  {file.name}
                </div>
                <audio
                  src={url}
                  controls
                  autoPlay
                  className="w-full"
                  onLoadedData={() => setLoading(false)}
                  onError={() => {
                    setLoading(false);
                    setFailed(true);
                  }}
                />
              </div>
            )}

            {(kind === "pdf" || kind === "text") && (
              <iframe
                src={url}
                title={file.name}
                className="w-full h-full rounded-md bg-white"
                onLoad={() => setLoading(false)}
                onError={() => {
                  setLoading(false);
                  setFailed(true);
                }}
              />
            )}
          </div>
        )}
      </div>

      {/* 底部提示（视频拖拽 / 大文件） */}
      {kind === "video" && (
        <div className="pb-3 text-center text-[11px] text-white/40">
          支持拖动进度条，按需分段加载
        </div>
      )}
    </div>
  );
}
