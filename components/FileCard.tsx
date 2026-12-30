"use client";

import { useState } from "react";
import { motion } from "framer-motion";
import {
  FileText,
  FolderClosed,
  Trash2,
  Download,
  Link2,
  Pencil,
  Square,
  CheckSquare,
} from "lucide-react";
import { formatBytes, formatDate } from "@/lib/utils";
import { ShareDialog } from "@/components/ShareDialog";
import { MoveDialog } from "@/components/MoveDialog";
import type { FileRowDTO } from "@/app/drive/page";

export function FileCard({
  file,
  onOpen,
  onPreview,
  onDelete,
  onMoved,
  selectable = false,
  selected = false,
  onToggleSelect,
}: {
  file: FileRowDTO;
  onOpen?: () => void;
  onPreview?: () => void;
  onDelete: () => void;
  /** 重命名 / 移动成功后回调，用于刷新列表 */
  onMoved?: () => void;
  /** 是否展示复选框（批量选择模式） */
  selectable?: boolean;
  /** 当前是否被选中 */
  selected?: boolean;
  /** 勾选 / 取消勾选 */
  onToggleSelect?: () => void;
}) {
  const Icon = file.isFolder ? FolderClosed : FileText;
  const href = file.isFolder ? undefined : `/api/download/${file.id}`;
  const [shareOpen, setShareOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);

  return (
    <div
      className={
        selected
          ? "group grid grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_128px] px-3 lg:px-4 h-12 items-center text-[13px] transition-colors bg-ink-50/60"
          : "group grid grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_128px] px-3 lg:px-4 h-12 items-center text-[13px] transition-colors hover:bg-ink-50/60"
      }
    >
      {selectable && (
        <button
          type="button"
          onClick={onToggleSelect}
          className="mr-2 size-4 shrink-0 grid place-items-center rounded text-ink-400 hover:text-ink-700 transition"
          aria-label={selected ? "取消选择" : "选择"}
          aria-pressed={selected}
        >
          {selected ? (
            <CheckSquare className="size-4" strokeWidth={1.8} />
          ) : (
            <Square className="size-4" strokeWidth={1.8} />
          )}
        </button>
      )}
      <div
        className="flex items-center gap-3 min-w-0 cursor-pointer"
        onClick={file.isFolder ? onOpen : onPreview}
        role="button"
        title={file.isFolder ? "打开文件夹" : "预览"}
      >
        {!file.isFolder && file.thumbnailKey ? (
          // 前端 Canvas 生成的缩略图：正方形裁剪，未加载完成前保留底色避免闪烁
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/thumbnail/${file.id}`}
            alt=""
            loading="lazy"
            className="size-6 shrink-0 rounded object-cover bg-ink-100"
          />
        ) : (
          <Icon className="size-4 shrink-0 text-ink-400" strokeWidth={1.8} />
        )}
        <span className="truncate text-ink-900 group-hover:underline">
          {file.name}
        </span>
      </div>

      <span className="text-[12px] text-ink-400 tabular-nums">
        {file.isFolder ? "—" : formatBytes(file.size)}
      </span>

      <span className="hidden lg:block text-[12px] text-ink-400">
        {formatDate(file.updatedAt)}
      </span>

      <div className="touch-actions flex items-center gap-1 opacity-100 lg:opacity-0 lg:group-hover:opacity-100 transition-opacity">
        {!file.isFolder && (
          <motion.button
            whileTap={{ scale: 0.98 }}
            onClick={() => setShareOpen(true)}
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
            aria-label="分享"
          >
            <Link2 className="size-3.5" strokeWidth={1.8} />
          </motion.button>
        )}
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
        {file.isFolder && (
          <motion.a
            whileTap={{ scale: 0.98 }}
            href={`/api/download/folder/${file.id}`}
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
            aria-label="打包下载文件夹"
            title="打包下载（ZIP）"
          >
            <Download className="size-3.5" strokeWidth={1.8} />
          </motion.a>
        )}
        <motion.button
          whileTap={{ scale: 0.98 }}
          onClick={() => setMoveOpen(true)}
          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
          aria-label="重命名或移动"
          title="重命名 / 移动"
        >
          <Pencil className="size-3.5" strokeWidth={1.8} />
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.98 }}
          onClick={onDelete}
          className="size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-100 transition"
          aria-label="删除"
        >
          <Trash2 className="size-3.5" strokeWidth={1.8} />
        </motion.button>
      </div>

      {shareOpen && (
        <ShareDialog fileId={file.id} onClose={() => setShareOpen(false)} />
      )}

      {moveOpen && (
        <MoveDialog
          file={{
            id: file.id,
            name: file.name,
            parentId: file.parentId,
            isFolder: file.isFolder,
          }}
          onClose={() => setMoveOpen(false)}
          onDone={() => {
            setMoveOpen(false);
            onMoved?.();
          }}
        />
      )}
    </div>
  );
}