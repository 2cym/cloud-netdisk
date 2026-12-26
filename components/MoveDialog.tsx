"use client";

import { useEffect, useMemo, useState } from "react";
import { FolderClosed, FolderOpen, X } from "lucide-react";

/**
 * 「重命名 / 移动」对话框。
 *
 * 目标目录用**带完整路径**的扁平列表来选，而不是嵌套树：
 * 同名文件夹可能出现在不同分支，只给名字用户分不清。
 *
 * 冲突提示：服务端返回 409 name_conflict 时，直接把错误文案显示出来，
 * 不在前端「猜」一个名字覆盖过去（那会静默改变用户的意图）。
 */

export type MoveDialogTarget = {
  id: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
};

type FolderOption = {
  id: string;
  path: string[];
  /** 该目录自身及其所有子孙的 id —— 移动文件夹时不能选这些 */
  descendantIds: string[];
};

export function MoveDialog({
  file,
  currentFolderId,
  onClose,
  onDone,
}: {
  file: MoveDialogTarget;
  /** 目标目录列表的来源：当前用户全部文件夹 */
  currentFolderId: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState(file.name);
  const [targetParentId, setTargetParentId] = useState<string | null>(file.parentId);
  const [folders, setFolders] = useState<FolderOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/folders/tree", { cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) setFolders([]);
          return;
        }
        const data = (await res.json()) as {
          tree?: {
            id: string;
            name: string;
            path: string[];
            children: { id: string; name: string; path: string[]; children: any[] }[];
          }[];
        };
        const out: FolderOption[] = [];
        const walk = (
          nodes: { id: string; name: string; path: string[]; children: any[] }[],
          inherited: string[],
        ) => {
          for (const n of nodes) {
            const descendants = [n.id, ...inherited];
            out.push({ id: n.id, path: n.path ?? [n.name], descendantIds: descendants });
            if (n.children?.length) walk(n.children, descendants);
          }
        };
        walk(data.tree ?? [], []);
        if (!cancelled) setFolders(out);
      } catch {
        if (!cancelled) setFolders([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * 可选目标目录：
   *   - 排除被移动条目自身（文件夹不能移进自己）；
   *   - 排除它的所有子孙目录（否则成环）；
   *   - 「根目录」始终可选。
   */
  const options = useMemo(() => {
    const blocked = new Set<string>();
    if (file.isFolder) {
      // 文件夹自身的 id 由后端拦截，这里额外排除子孙目录
      const own = folders?.find((f) => f.id === file.id);
      for (const d of own?.descendantIds ?? []) blocked.add(d);
    }
    const list = (folders ?? []).filter((f) => !blocked.has(f.id));
    return [
      { id: "", path: ["根目录"] as string[] },
      ...list.map((f) => ({ id: f.id, path: f.path })),
    ];
  }, [folders, file.id, file.isFolder]);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/files/${file.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          parentId: targetParentId,
        }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as
          | { message?: string; error?: string }
          | null;
        setError(data?.message ?? "操作失败，请稍后重试");
        return;
      }
      onDone();
    } catch {
      setError("网络错误，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-ink-950/40 px-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-hairline bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[14px] font-medium text-ink-900">
              重命名 / 移动
            </h3>
            <p className="mt-1 text-[12px] text-ink-400">
              {file.name}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="size-7 grid place-items-center rounded-md text-ink-400 hover:bg-ink-100 hover:text-ink-700 transition"
            aria-label="关闭"
          >
            <X className="size-4" strokeWidth={1.8} />
          </button>
        </div>

        <label className="mt-4 block text-[12px] text-ink-500">名称</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={255}
          className="mt-1 w-full h-9 px-3 rounded-lg border border-hairline text-[13px] text-ink-900 outline-none focus:border-ink-300"
          placeholder="文件名称"
        />

        <label className="mt-4 block text-[12px] text-ink-500">移动到</label>
        <div className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-hairline">
          {folders === null && (
            <div className="px-3 py-6 text-center text-[12px] text-ink-400">
              加载目录中…
            </div>
          )}
          {folders !== null &&
            options.map((opt) => {
              const selected = (opt.id || null) === targetParentId;
              return (
                <button
                  key={opt.id || "__root__"}
                  type="button"
                  onClick={() => setTargetParentId(opt.id || null)}
                  className={
                    selected
                      ? "w-full flex items-center gap-2 px-3 h-9 text-left text-[13px] bg-ink-50 text-ink-900"
                      : "w-full flex items-center gap-2 px-3 h-9 text-left text-[13px] text-ink-700 hover:bg-ink-50"
                  }
                >
                  {opt.id === "" ? (
                    <FolderOpen className="size-3.5 shrink-0 text-ink-400" strokeWidth={1.8} />
                  ) : (
                    <FolderClosed className="size-3.5 shrink-0 text-ink-400" strokeWidth={1.8} />
                  )}
                  <span className="truncate">{opt.path.join(" / ")}</span>
                </button>
              );
            })}
        </div>

        {error && (
          <div className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-[12px] text-red-600">
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="h-8 px-3 rounded-lg border border-hairline text-[12px] text-ink-600 hover:bg-ink-50 transition disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !name.trim()}
            className="h-8 px-3 rounded-lg bg-ink-900 text-white text-[12px] hover:bg-ink-800 transition disabled:opacity-50"
          >
            {busy ? "处理中…" : "确定"}
          </button>
        </div>
      </div>
    </div>
  );
}
