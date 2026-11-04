"use client";

import { useEffect, useState, useCallback } from "react";
import { useSession } from "next-auth/react";
import { SkeletonRow } from "@/components/ui/Skeleton";
import { FileCard } from "@/components/FileCard";
import { Sidebar } from "@/components/Sidebar";
import { Topbar } from "@/components/Topbar";
import { UploadDropzone } from "@/components/UploadDropzone";

export type FileRowDTO = {
  id: string;
  parentId: string | null;
  userId: string;
  name: string;
  isFolder: boolean;
  size: number;
  mime: string | null;
  r2Key: string | null;
  createdAt: string;
  updatedAt: string;
};

export default function DrivePage() {
  const { status } = useSession();
  const [rows, setRows] = useState<FileRowDTO[] | null>(null);
  const [parentId, setParentId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (pid: string | null) => {
    setRows(null);
    const q = pid ? `?parentId=${encodeURIComponent(pid)}` : "";
    const res = await fetch(`/api/files${q}`, { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { files: FileRowDTO[] };
    setRows(data.files ?? []);
  }, []);

  useEffect(() => {
    if (status === "authenticated") void load(parentId);
  }, [status, parentId, load]);

  function enter(id: string) {
    setParentId(id);
    history.pushState({ parentId: id }, "");
  }

  async function createFolder() {
    const name = window.prompt("文件夹名称");
    if (!name?.trim()) return;
    setBusy(true);
    await fetch("/api/files", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim(), parentId, isFolder: true }),
    });
    setBusy(false);
    if (parentId) void load(parentId);
    else void load(null);
    refreshStats();
  }

  async function remove(id: string) {
    setBusy(true);
    await fetch(`/api/files/${id}`, { method: "DELETE" });
    setBusy(false);
    void load(parentId);
    refreshStats();
  }

  function onUploaded() {
    void load(parentId);
    refreshStats();
  }

  function refreshStats() {
    // 通知侧边栏重新拉取 /api/stats，让"已用空间"立即更新
    window.dispatchEvent(new Event("stats:refresh"));
  }

  return (
    <div className="min-h-full">
      <div className="fixed inset-y-0 left-0 w-[248px] z-30">
        <Sidebar />
      </div>
      <div className="pl-[248px]">
        <div className="fixed top-0 left-[248px] right-0 z-20">
          <Topbar onNewFolder={createFolder} canCreate={status === "authenticated"} busy={busy} />
        </div>
        <main className="pt-[72px] px-8 pb-16">
          <div className="max-w-[1100px] mx-auto">
            <UploadDropzone parentId={parentId} onUploaded={onUploaded} />

            <h2 className="mt-10 mb-3 text-[13px] font-medium text-ink-600">文件</h2>

            <div className="rounded-lg border border-hairline bg-white overflow-hidden">
              <div className="grid grid-cols-[1fr_110px_130px_128px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
                <span>名称</span>
                <span>大小</span>
                <span>修改时间</span>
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
                  空目录
                </div>
              )}

              {rows !== null && rows.length > 0 && (
                <div className="divide-y divide-hairline">
                  {rows.map((f) => (
                    <FileCard
                      key={f.id}
                      file={f}
                      onOpen={f.isFolder ? () => enter(f.id) : undefined}
                      onDelete={() => remove(f.id)}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
