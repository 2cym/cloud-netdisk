"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight, FolderClosed } from "lucide-react";
import { cn } from "@/lib/utils";

type FolderNode = {
  id: string;
  name: string;
  parentId: string | null;
  children: FolderNode[];
};

const INDENT = 12;

function readActiveFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get("folderId");
}

/**
 * 侧边栏文件夹树。
 * - 数据一次性由 /api/folders/tree 返回，前端只做递归渲染；
 * - 默认展开第一层，更深层级按需点开；
 * - 点击节点跳转 /drive?folderId=xxx，面板内不额外请求（由 drive 页加载列表）。
 */
export function FolderTree() {
  const router = useRouter();
  const [tree, setTree] = useState<FolderNode[] | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [active, setActive] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/folders/tree", { cache: "no-store" });
      if (!res.ok) {
        setTree([]);
        return;
      }
      const data = (await res.json()) as { tree?: FolderNode[] };
      const next = data.tree ?? [];
      setTree(next);
      // 首次加载默认展开第一层；后续刷新保留用户已有的展开状态
      setExpanded((prev) =>
        prev.size > 0 ? prev : new Set(next.map((n) => n.id)),
      );
    } catch {
      setTree([]);
    }
  }, []);

  useEffect(() => {
    setActive(readActiveFromUrl());
    void load();
  }, [load]);

  // 新建 / 删除 / 恢复文件夹后由页面触发刷新
  useEffect(() => {
    const handler = () => void load();
    window.addEventListener("folders:refresh", handler);
    return () => window.removeEventListener("folders:refresh", handler);
  }, [load]);

  // 从文件列表进入文件夹、或浏览器前进后退时同步高亮
  useEffect(() => {
    const sync = () => setActive(readActiveFromUrl());
    window.addEventListener("folder:active", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("folder:active", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  const toggle = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const navigate = useCallback(
    (id: string) => {
      setActive(id);
      router.push(`/drive?folderId=${encodeURIComponent(id)}`);
    },
    [router],
  );

  return (
    <div className="mt-1 mb-2">
      <div className="px-3 pb-1 text-[11px] text-ink-400">文件夹</div>

      {tree === null && (
        <div className="px-3 space-y-1.5">
          {[0, 1, 2].map((i) => (
            <div
              key={i}
              className="h-6 rounded-md skeleton"
              style={{ width: `${76 - i * 12}%` }}
            />
          ))}
        </div>
      )}

      {tree !== null && tree.length === 0 && (
        <div className="px-3 text-[11px] text-ink-300">暂无文件夹</div>
      )}

      {tree !== null &&
        tree.map((node) => (
          <TreeRow
            key={node.id}
            node={node}
            depth={0}
            expanded={expanded}
            onToggle={toggle}
            activeId={active}
            onNavigate={navigate}
          />
        ))}
    </div>
  );
}

function TreeRow({
  node,
  depth,
  expanded,
  onToggle,
  activeId,
  onNavigate,
}: {
  node: FolderNode;
  depth: number;
  expanded: Set<string>;
  onToggle: (id: string) => void;
  activeId: string | null;
  onNavigate: (id: string) => void;
}) {
  const hasChildren = node.children.length > 0;
  const open = expanded.has(node.id);
  const isActive = activeId === node.id;

  return (
    <>
      <div
        className={cn(
          "group w-full h-7 pr-2 inline-flex items-center gap-1 rounded-md text-[12px] transition-colors",
          isActive
            ? "bg-ink-50 text-ink-950 font-medium"
            : "text-ink-600 hover:bg-ink-50",
        )}
        style={{ paddingLeft: 8 + depth * INDENT }}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (hasChildren) onToggle(node.id);
          }}
          className={cn(
            "size-4 shrink-0 grid place-items-center rounded",
            hasChildren ? "text-ink-400 hover:text-ink-700" : "invisible",
          )}
          aria-label={open ? "折叠" : "展开"}
          tabIndex={hasChildren ? 0 : -1}
        >
          {open ? (
            <ChevronDown className="size-3" strokeWidth={2} />
          ) : (
            <ChevronRight className="size-3" strokeWidth={2} />
          )}
        </button>

        <button
          type="button"
          onClick={() => onNavigate(node.id)}
          className="min-w-0 flex-1 h-full inline-flex items-center gap-1.5 text-left"
          title={node.name}
        >
          <FolderClosed className="size-3.5 shrink-0 text-ink-400" strokeWidth={1.8} />
          <span className="truncate">{node.name}</span>
        </button>
      </div>

      {open &&
        hasChildren &&
        node.children.map((child) => (
          <TreeRow
            key={child.id}
            node={child}
            depth={depth + 1}
            expanded={expanded}
            onToggle={onToggle}
            activeId={activeId}
            onNavigate={onNavigate}
          />
        ))}
    </>
  );
}
