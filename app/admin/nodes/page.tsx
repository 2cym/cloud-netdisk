"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { ShieldCheck, Users, Link2, Server } from "lucide-react";

type NodeItem = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucketName: string;
  accessKey: string;
  hasSecret: boolean;
  isActive: boolean;
};

const EMPTY_FORM = {
  name: "",
  endpoint: "",
  region: "us-west-004",
  bucketName: "",
  accessKey: "",
  secretKey: "",
};

export default function AdminNodesPage() {
  const { status: authStatus } = useSession();
  const router = useRouter();
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [rows, setRows] = useState<NodeItem[] | null>(null);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/nodes", { cache: "no-store" });
    if (res.status === 403) {
      setAuthed(false);
      return;
    }
    if (!res.ok) return;
    setAuthed(true);
    const data = (await res.json()) as { nodes: NodeItem[] };
    setRows(data.nodes ?? []);
  }, []);

  useEffect(() => {
    if (authStatus === "loading") return;
    if (authStatus === "unauthenticated") {
      router.push("/");
      return;
    }
    void load();
  }, [authStatus, load, router]);

  async function addNode() {
    if (!form.name || !form.endpoint || !form.bucketName || !form.accessKey || !form.secretKey) {
      return;
    }
    setBusy(true);
    await fetch("/api/admin/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    setBusy(false);
    setForm({ ...EMPTY_FORM });
    void load();
  }

  async function toggleActive(n: NodeItem) {
    setBusyId(n.id);
    await fetch(`/api/admin/nodes/${n.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !n.isActive }),
    });
    setBusyId(null);
    void load();
  }

  async function removeNode(n: NodeItem) {
    if (!window.confirm(`删除存储节点「${n.name}」？`)) return;
    setBusyId(n.id);
    await fetch(`/api/admin/nodes/${n.id}`, { method: "DELETE" });
    setBusyId(null);
    void load();
  }

  if (authed === false) {
    return (
      <div className="min-h-screen grid place-items-center bg-white">
        <div className="text-center">
          <div className="text-[16px] font-medium text-ink-900 mb-2">403 · 无访问权限</div>
          <div className="text-[13px] text-ink-400">仅管理员可访问后台</div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex bg-[#f7f8fa]">
      <aside className="w-[240px] shrink-0 border-r border-hairline bg-white/80">
        <div className="h-[64px] px-5 flex items-center gap-2 text-[15px] font-medium text-ink-950">
          <ShieldCheck className="size-5 text-ink-700" strokeWidth={1.8} />
          管理后台
        </div>
        <nav className="px-3">
          <a
            href="/admin/users"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <Users className="size-4" strokeWidth={1.8} />
            人员管理
          </a>
          <a
            href="/admin/shares"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] text-ink-600 hover:bg-ink-50 transition"
          >
            <Link2 className="size-4" strokeWidth={1.8} />
            全站分享
          </a>
          <a
            href="/admin/nodes"
            className="w-full h-9 px-3 mb-0.5 inline-flex items-center gap-2.5 rounded-md text-[13px] transition bg-ink-50 text-ink-950 font-medium"
          >
            <Server className="size-4" strokeWidth={1.8} />
            存储节点
          </a>
        </nav>
      </aside>

      <main className="flex-1 px-8 py-8">
        <div className="text-[14px] font-medium text-ink-900 mb-4">存储节点</div>

        {/* 添加节点表单 */}
        <div className="rounded-lg border border-hairline bg-white p-4 mb-6 max-w-[560px]">
          <div className="text-[13px] font-medium text-ink-700 mb-3">添加节点</div>
          <div className="grid grid-cols-2 gap-3">
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">节点名称</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </label>
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">Endpoint</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.endpoint}
                onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                placeholder="https://s3.example.com"
              />
            </label>
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">Region</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.region}
                onChange={(e) => setForm({ ...form, region: e.target.value })}
              />
            </label>
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">Bucket Name</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.bucketName}
                onChange={(e) => setForm({ ...form, bucketName: e.target.value })}
              />
            </label>
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">Access Key ID</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.accessKey}
                onChange={(e) => setForm({ ...form, accessKey: e.target.value })}
              />
            </label>
            <label className="col-span-1 block">
              <span className="text-[12px] text-ink-500">Secret Access Key</span>
              <input
                type="password"
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.secretKey}
                onChange={(e) => setForm({ ...form, secretKey: e.target.value })}
              />
            </label>
          </div>
          <button
            onClick={addNode}
            disabled={busy}
            className="mt-3 h-8 px-4 rounded-md bg-ink-900 text-white text-[13px] hover:bg-ink-800 transition disabled:opacity-40"
          >
            {busy ? "添加中…" : "添加节点"}
          </button>
        </div>

        {/* 节点列表 */}
        <div className="rounded-lg border border-hairline bg-white overflow-hidden">
          <div className="grid grid-cols-[1fr_1fr_120px_90px_120px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
            <span>节点</span>
            <span>Endpoint</span>
            <span>Bucket</span>
            <span>状态</span>
            <span>操作</span>
          </div>

          {rows === null && (
            <div className="px-4 py-12 text-center text-[13px] text-ink-400">
              加载中…
            </div>
          )}

          {rows !== null && rows.length === 0 && (
            <div className="px-4 py-12 text-center text-[13px] text-ink-400">
              暂无存储节点
            </div>
          )}

          {rows !== null && rows.length > 0 && (
            <div className="divide-y divide-hairline">
              {rows.map((n) => (
                <div
                  key={n.id}
                  className="grid grid-cols-[1fr_1fr_120px_90px_120px] px-4 h-12 items-center text-[13px]"
                >
                  <div>
                    <span className="text-ink-900">{n.name}</span>
                    <span className="ml-2 text-[11px] text-ink-400">
                      {n.hasSecret ? "密钥已配置" : "无密钥"}
                    </span>
                  </div>
                  <span className="truncate text-[12px] text-ink-500">{n.endpoint}</span>
                  <span className="text-[12px] text-ink-400">{n.bucketName}</span>
                  <span className="text-[12px]">
                    {n.isActive ? (
                      <span className="text-green-600">启用</span>
                    ) : (
                      <span className="text-ink-400">停用</span>
                    )}
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => toggleActive(n)}
                      disabled={busyId === n.id}
                      className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition disabled:opacity-40"
                    >
                      {n.isActive ? "停用" : "启用"}
                    </button>
                    <button
                      onClick={() => removeNode(n)}
                      disabled={busyId === n.id}
                      className="h-7 px-2 rounded-md text-[12px] border border-red-200 text-red-600 hover:bg-red-50 transition disabled:opacity-40"
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}