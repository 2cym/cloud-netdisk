"use client";

import { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Download, FileQuestion, Loader2, X } from "lucide-react";
import { formatBytes } from "@/lib/utils";
import { decodeText, docxToHtml } from "@/lib/document-preview";

export type PreviewFile = {
  id: string;
  name: string;
  mime: string | null;
  size: number;
};

type Kind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "markdown"
  | "docx"
  | "other";

const TEXT_EXT = new Set([
  "txt", "log", "csv", "tsv", "json", "yml", "yaml", "xml", "ini",
  "conf", "env", "ts", "tsx", "js", "jsx", "css", "scss", "py", "go",
  "rs", "java", "c", "h", "cpp", "sh", "sql",
]);

/** 纯文本渲染上限，避免超大日志把 DOM 撑爆 */
const MAX_TEXT_CHARS = 1_500_000;

function extOf(name: string): string {
  return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

function detectKind(mime: string | null, name: string): Kind {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  const ext = extOf(name);

  if (ext === "md" || ext === "markdown" || m === "text/markdown") return "markdown";
  if (
    ext === "docx" ||
    m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m === "application/pdf" || ext === "pdf") return "pdf";
  if (TEXT_EXT.has(ext) || m.startsWith("text/")) return "text";
  return "other";
}

type DocState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "ready";
      text?: string;
      html?: string;
      encoding?: string;
      truncated?: boolean;
    }
  | { status: "error"; error: string };

export function PreviewModal({
  file,
  onClose,
}: {
  file: PreviewFile;
  onClose: () => void;
}) {
  const kind = useMemo(
    () => detectKind(file.mime, file.name),
    [file.mime, file.name],
  );
  const isDoc = kind === "text" || kind === "markdown" || kind === "docx";

  const [doc, setDoc] = useState<DocState>({ status: "idle" });
  const [mediaFailed, setMediaFailed] = useState(false);
  const [mediaLoading, setMediaLoading] = useState(true);

  const url = `/api/preview/${file.id}`;

  // 关闭：ESC + 锁定背景滚动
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

  useEffect(() => {
    setMediaFailed(false);
    setMediaLoading(true);
    setDoc({ status: "idle" });
  }, [file.id]);

  // 文档类：拉取完整字节流后在前端解析（txt 判编码 / md 渲染 / docx 转 HTML）
  useEffect(() => {
    if (!isDoc) return;

    let cancelled = false;
    setDoc({ status: "loading" });

    (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error("文件加载失败");
      const buffer = await res.arrayBuffer();

      if (kind === "docx") {
        const html = await docxToHtml(buffer);
        if (!cancelled) setDoc({ status: "ready", html });
        return;
      }

      const { text, encoding } = decodeText(buffer);
      const truncated = text.length > MAX_TEXT_CHARS;
      if (!cancelled) {
        setDoc({
          status: "ready",
          text: truncated ? text.slice(0, MAX_TEXT_CHARS) : text,
          encoding,
          truncated,
        });
      }
    })().catch((err: unknown) => {
      if (cancelled) return;
      setDoc({
        status: "error",
        error: err instanceof Error ? err.message : "解析失败",
      });
    });

    return () => {
      cancelled = true;
    };
  }, [isDoc, kind, url]);

  // ---------- 文档：纯色面板 + 独立滚动 ----------
  if (isDoc) {
    const badge =
      kind === "docx"
        ? "Word 渲染"
        : kind === "markdown"
          ? "Markdown 渲染"
          : doc.status === "ready" && doc.encoding
            ? `自动识别编码 · ${doc.encoding}`
            : "自动识别编码";

    return (
      <div
        className="fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm grid place-items-center p-3 sm:p-6"
        onClick={onClose}
        role="dialog"
        aria-modal="true"
        aria-label={`预览 ${file.name}`}
      >
        <div
          className="w-[min(920px,94vw)] h-[88vh] rounded-xl overflow-hidden flex flex-col bg-white dark:bg-[#1c1c1e] shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          {/* 顶栏 */}
          <div className="h-12 px-3 sm:px-4 flex items-center gap-3 border-b border-hairline shrink-0">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] text-ink-900">{file.name}</div>
              <div className="text-[11px] text-ink-400">
                {formatBytes(file.size)} · {badge}
              </div>
            </div>
            <a
              href={`/api/download/${file.id}`}
              download
              className="h-8 px-2.5 sm:px-3 inline-flex items-center gap-1.5 rounded-md border border-hairline text-[12px] text-ink-600 hover:bg-ink-50 transition shrink-0"
            >
              <Download className="size-3.5" strokeWidth={1.8} />
              <span className="hidden sm:inline">下载</span>
            </a>
            <button
              onClick={onClose}
              className="size-8 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition shrink-0"
              aria-label="关闭预览"
            >
              <X className="size-4" strokeWidth={1.8} />
            </button>
          </div>

          {/* 内容：独立滚动区 */}
          <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-8 py-5">
            {doc.status === "loading" || doc.status === "idle" ? (
              <div className="h-full grid place-items-center">
                <Loader2 className="size-5 animate-spin text-ink-300" />
              </div>
            ) : doc.status === "error" ? (
              <div className="h-full grid place-items-center text-center">
                <div>
                  <div className="text-[13px] text-ink-500 mb-2">{doc.error}</div>
                  <a
                    href={`/api/download/${file.id}`}
                    download
                    className="text-[12px] text-ink-700 underline"
                  >
                    下载文件
                  </a>
                </div>
              </div>
            ) : kind === "markdown" ? (
              <div className="doc-prose prose prose-neutral dark:prose-invert max-w-none">
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  rehypePlugins={[rehypeHighlight]}
                >
                  {doc.text ?? ""}
                </ReactMarkdown>
              </div>
            ) : kind === "docx" ? (
              <div
                className="doc-prose prose prose-neutral dark:prose-invert max-w-none"
                // 已通过 sanitizeHtml 移除 script / on* 事件 / javascript: 链接
                dangerouslySetInnerHTML={{ __html: doc.html ?? "" }}
              />
            ) : (
              <>
                {doc.truncated && (
                  <div className="mb-3 text-[11px] text-ink-400">
                    文件过大，仅显示前 {MAX_TEXT_CHARS.toLocaleString()} 个字符
                  </div>
                )}
                <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-7 text-ink-800 dark:text-ink-100">
                  {doc.text ?? ""}
                </pre>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---------- 媒体 / PDF：全屏沉浸布局 ----------
  return (
    <div
      className="fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm flex flex-col"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${file.name}`}
    >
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

      <div
        className="flex-1 min-h-0 px-4 pb-4 flex items-center justify-center"
        onClick={(e) => e.stopPropagation()}
      >
        {kind === "other" || mediaFailed ? (
          <div className="text-center text-white/70">
            <FileQuestion className="size-8 mx-auto mb-3" strokeWidth={1.5} />
            <div className="text-[13px] mb-1">该类型暂不支持在线预览</div>
            <div className="text-[12px] text-white/40 mb-4">可下载后用本地应用打开</div>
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
            {mediaLoading && (
              <div className="absolute inset-0 grid place-items-center pointer-events-none">
                <Loader2 className="size-5 animate-spin text-white/50" />
              </div>
            )}

            {kind === "image" && (
              <img
                src={url}
                alt={file.name}
                className="max-w-full max-h-full object-contain rounded-md"
                onLoad={() => setMediaLoading(false)}
                onError={() => {
                  setMediaLoading(false);
                  setMediaFailed(true);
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
                onLoadedData={() => setMediaLoading(false)}
                onError={() => {
                  setMediaLoading(false);
                  setMediaFailed(true);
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
                  onLoadedData={() => setMediaLoading(false)}
                  onError={() => {
                    setMediaLoading(false);
                    setMediaFailed(true);
                  }}
                />
              </div>
            )}

            {kind === "pdf" && (
              <iframe
                src={url}
                title={file.name}
                className="w-full h-full rounded-md bg-white"
                onLoad={() => setMediaLoading(false)}
                onError={() => {
                  setMediaLoading(false);
                  setMediaFailed(true);
                }}
              />
            )}
          </div>
        )}
      </div>

      {kind === "video" && (
        <div className="pb-3 text-center text-[11px] text-white/40">
          支持拖动进度条，按需分段加载
        </div>
      )}
    </div>
  );
}
