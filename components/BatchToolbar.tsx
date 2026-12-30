"use client";

import { FolderInput, Trash2, X } from "lucide-react";

/**
 * 批量操作工具条。
 *
 * 只在有选中项时出现，显示选中数量与可用操作。
 *
 * 失败处理由调用方负责：服务端返回**逐项结果**，
 * 页面据此提示「成功 N 个，失败 M 个」；失败的条目保持选中，
 * 用户可以改目标目录后重试（而不是重新去找是哪几个失败了）。
 */
export function BatchToolbar({
  selectedIds,
  onMove,
  onDelete,
  onClear,
  disabled = false,
}: {
  selectedIds: string[];
  onMove: () => void;
  onDelete: () => void;
  onClear: () => void;
  /** 批量操作进行中：禁用按钮，避免重复提交 */
  disabled?: boolean;
}) {
  if (selectedIds.length === 0) return null;

  return (
    <div className="sticky top-2 z-20 mt-4 rounded-2xl border border-hairline bg-white px-3 py-2 shadow-sm">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-[13px] text-ink-900">
          已选 <span className="font-medium tabular-nums">{selectedIds.length}</span> 项
        </span>

        <button
          type="button"
          onClick={onMove}
          disabled={disabled}
          className="h-7 px-2.5 rounded-lg border border-hairline text-[12px] text-ink-700 hover:bg-ink-50 transition disabled:opacity-50 inline-flex items-center gap-1.5"
        >
          <FolderInput className="size-3.5" strokeWidth={1.8} />
          移动到…
        </button>

        <button
          type="button"
          onClick={onDelete}
          disabled={disabled}
          className="h-7 px-2.5 rounded-lg border border-hairline text-[12px] text-red-600 hover:bg-red-50 transition disabled:opacity-50 inline-flex items-center gap-1.5"
        >
          <Trash2 className="size-3.5" strokeWidth={1.8} />
          删除
        </button>

        <button
          type="button"
          onClick={onClear}
          disabled={disabled}
          className="h-7 px-2.5 rounded-lg text-[12px] text-ink-500 hover:bg-ink-50 transition disabled:opacity-50 inline-flex items-center gap-1.5"
        >
          <X className="size-3.5" strokeWidth={1.8} />
          取消选择
        </button>
      </div>
    </div>
  );
}
