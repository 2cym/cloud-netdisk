"use client";

import { Suspense, useEffect, useState, useCallback } from "react";
import { useSession } from "next-auth/react";
import { useRouter, useSearchParams } from "next/navigation";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { FileCard } from "@/components/FileCard";
import { Sidebar } from "@/components/Sidebar";
import { Topbar } from "@/components/Topbar";
import { UploadDropzone } from "@/components/UploadDropzone";
import { PreviewModal } from "@/components/PreviewModal";

export type FileRowDTO = {
  id: string;
  parentId: string | null;
  userId: string;
  name: string;
  isFolder: boolean;
  size: number;
  mime: string | null;
  r2Key: string | null;
  thumbnailKey: string | null;
  createdAt: string;
  updatedAt: string;
};

const TYPE_FILTERS = [
  { key: "", label: "全部" },
  { key: "image", label: "图片" },
  { key: "document", label: "文档" },
  { key: "video", label: "视频" },
  { key: "audio", label: "音频" },
  { key: "archive", label: "压缩包" },
] as const;

export default function DrivePage() {
  // useSearchParams 需要 Suspense 边界，否则静态预渲染会报 CSR bailout
  return (
    <Suspense fallback={null}>
      <DriveView />
    </Suspense>
  );
}

function DriveView() {
  const { status } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const folderId = searchParams.get("folderId");
  const [rows, setRows] = useState<FileRowDTO[] | null>(null);
  const [parentId, setParentId] = useState<string | null>(folderId);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  const [debouncedQ, setDebouncedQ] = useState("");
  const [type, setType] = useState("");
  const [preview, setPreview] = useState<FileRowDTO | null>(null);

  // 侧边栏文件夹树 / 浏览器前进后退都会改 URL，这里统一映射到 parentId
  useEffect(() => {
    setParentId(folderId);
  }, [folderId]);

  // 300ms 防抖：停止输入 300ms 后才触发搜索
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(async (pid: string | null, q: string, t: string) => {
    setRows(null);
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (t) params.set("type", t);
    else if (!q && pid) params.set("parentId", pid);
    const qs = params.toString();
    const res = await fetch(`/api/files${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { files: FileRowDTO[] };
    setRows(data.files ?? []);
  }, []);

  useEffect(() => {
    if (status === "authenticated") void load(parentId, debouncedQ, type);
  }, [status, parentId, debouncedQ, type, load]);

  function enter(id: string) {
    router.push(`/drive?folderId=${encodeURIComponent(id)}`);
    // 通知侧边栏树同步高亮（树不订阅 URL，避免 useSearchParams 的静态渲染约束）
    window.dispatchEvent(new Event("folder:active"));
  }

  async function createFolder() {
    const name = window.prompt("文件夹名称");
    if (!name?.trim()) return;
    setBusy(true);
    const res = await fetch("/api/files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), parentId, isFolder: true }),
    });
    setBusy(false);
    // 同名冲突（409）由服务端裁决：这里把原因告知用户，而不是静默失败
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as
        | { message?: string; error?: string }
        | null;
      window.alert(data?.message ?? "创建文件夹失败");
      return;
    }
    void load(parentId, debouncedQ, type);
    refreshStats();
    window.dispatchEvent(new Event("folders:refresh"));
  }

  async function remove(id: string) {
    setBusy(true);
    await fetch(`/api/files/${id}`, { method: "DELETE" });
    setBusy(false);
    void load(parentId, debouncedQ, type);
    refreshStats();
    window.dispatchEvent(new Event("folders:refresh"));
  }

  function onUploaded() {
    void load(parentId, debouncedQ, type);
    refreshStats();
  }

  function refreshStats() {
    // 通知侧边栏重新拉取 /api/stats，让"已用空间"立即更新
    window.dispatchEvent(new Event("stats:refresh"));
  }

  return (
    <div className="min-h-full">
      <div className="app-sidebar">
        <Sidebar />
      </div>
      <div className="app-topbar">
        <Topbar
          onNewFolder={createFolder}
          canCreate={status === "authenticated"}
          busy={busy}
          search={search}
          onSearchChange={setSearch}
        />
      </div>
      <main className="app-content pr-3 sm:pr-6 pb-16">
        <div className="max-w-[1100px] mx-auto">
          <UploadDropzone parentId={parentId} onUploaded={onUploaded} />

          <div className="mt-4 flex items-center gap-2 overflow-x-auto no-scrollbar">
            {TYPE_FILTERS.map((f) => (
              <button
                key={f.key}
                onClick={() => setType(f.key)}
                className={
                  type === f.key
                    ? "h-7 px-3 rounded-full bg-ink-900 text-white text-[12px] transition shrink-0"
                    : "h-7 px-3 rounded-full border border-hairline text-ink-600 hover:bg-ink-50 text-[12px] transition shrink-0"
                }
              >
                {f.label}
              </button>
            ))}
          </div>

          {debouncedQ && (
            <div className="mt-4 text-[12px] text-ink-400">
              正在全局搜索：“{debouncedQ}”
            </div>
          )}

          <h2 className="mt-10 mb-3 text-[13px] font-medium text-ink-600">
            {debouncedQ ? "搜索结果" : "文件"}
          </h2>

          <div className="rounded-2xl border border-hairline bg-white overflow-hidden">
              <div className="grid grid-cols-[1fr_64px_104px] lg:grid-cols-[1fr_110px_130px_128px] px-3 lg:px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
                <span>名称</span>
                <span>大小</span>
                <span className="hidden lg:block">修改时间</span>
                <span>操作</span>
              </div>

              {rows === null && (
                <div className="divide-y divide-hairline">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <SkeletonRow key={i} />
                  ))}
                </div>
              )}

              {rows !== null && rows.length === 0 && (
                <div className="px-4 py-16 text-center text-[13px] text-ink-400">
                  {debouncedQ ? "没有匹配的文件" : "空目录"}
                </div>
              )}

              {rows !== null && rows.length > 0 && (
                <div className="divide-y divide-hairline">
                  {rows.map((f) => (
                    <FileCard
                      key={f.id}
                      file={f}
                      onOpen={f.isFolder ? () => enter(f.id) : undefined}
                      onPreview={f.isFolder ? undefined : () => setPreview(f)}
                      onDelete={() => remove(f.id)}
                      onMoved={() => {
                        void load(parentId, debouncedQ, type);
                        window.dispatchEvent(new Event("folders:refresh"));
                      }}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
      </main>

      {preview && (
        <PreviewModal file={preview} onClose={() => setPreview(null)} />
      )}
    </div>
  );
}