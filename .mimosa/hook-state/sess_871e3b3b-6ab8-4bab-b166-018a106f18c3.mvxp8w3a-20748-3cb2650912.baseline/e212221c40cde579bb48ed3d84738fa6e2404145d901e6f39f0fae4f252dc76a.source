"use client";

import { motion } from "framer-motion";
import { FileText, FolderClosed, Trash2, Download } from "lucide-react";
import { formatBytes, formatDate } from "@/lib/utils";
import type { FileRowDTO } from "@/app/drive/page";

export function FileCard({
  file,
  onOpen,
  onDelete,
}: {
  file: FileRowDTO;
  onOpen?: () => void;
  onDelete: () => void;
}) {
  const Icon = file.isFolder ? FolderClosed : FileText;
  const href = file.isFolder ? undefined : `/api/download/${file.id}`;

  return (
    <div className="group grid grid-cols-[1fr_120px_140px_96px] px-4 h-12 items-center text-[13px] transition-colors hover:bg-ink-50/60">
      <div
        className="flex items-center gap-3 min-w-0 cursor-pointer"
        onClick={onOpen}
        role={onOpen ? "button" : undefined}
      >
        <Icon className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
        {href ? (
          <a href={href} download className="truncate text-ink-900 hover:underline">
            {file.name}
          </a>
        ) : (
          <span className="truncate text-ink-900">{file.name}</span>
        )}
      </div>

      <span className="text-[12px] text-ink-400">
        {file.isFolder ? "—" : formatBytes(file.size)}
      </span>

      <span className="text-[12px] text-ink-400">{formatDate(file.updatedAt)}</span>

      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        {href && (
          <motion.a
            whileTap={{ scale: 0.98 }}
            href={href}
            download
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
            aria-label="下载"
          >
            <Download className="size-3.5" strokeWidth={1.8} />
          </motion.a>
        )}
        <motion.button
          whileTap={{ scale: 0.98 }}
          onClick={onDelete}
          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
          aria-label="删除"
        >
          <Trash2 className="size-3.5" strokeWidth={1.8} />
        </motion.button>
      </div>
    </div>
  );
}
