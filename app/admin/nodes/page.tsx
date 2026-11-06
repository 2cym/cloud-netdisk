"use client";

import { useCallback, useEffect, useState } from "react";

type NodeItem = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucketName: string;
  accessKeyMasked: string;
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

const ERROR_TEXT: Record<string, string> = {
  node_in_use: "该节点仍有文件或上传会话引用，禁止删除（请先停用并迁移数据）",
  missing_fields: "请填写完整的节点信息",
  not_found: "节点不存在",
  forbidden: "无权限",
  unauthorized: "登录状态已失效，请重新登录",
};

export default function AdminNodesPage() {
  const [rows, setRows] = useState<NodeItem[] | null>(null);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/nodes", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as { nodes: NodeItem[] };
    setRows(data.nodes ?? []);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function addNode() {
    if (!form.name || !form.endpoint || !form.bucketName || !form.accessKey || !form.secretKey) {
      setMessage(ERROR_TEXT.missing_fields);
      return;
    }
    setBusy(true);
    setMessage(null);
    const res = await fetch("/api/admin/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    setBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "添加失败");
      return;
    }
    setForm({ ...EMPTY_FORM });
    void load();
  }

  async function toggleActive(n: NodeItem) {
    setBusyId(n.id);
    setMessage(null);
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
    setMessage(null);
    const res = await fetch(`/api/admin/nodes/${n.id}`, { method: "DELETE" });
    setBusyId(null);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as {
        error?: string;
        files?: number;
        uploadSessions?: number;
      } | null;
      const base = ERROR_TEXT[data?.error ?? ""] ?? "删除失败";
      setMessage(
        data?.error === "node_in_use"
          ? `${base}：文件 ${data.files ?? 0} 个，会话 ${data.uploadSessions ?? 0} 个`
          : base,
      );
      return;
    }
    void load();
  }

  return (
    <>
      <div className="text-[14px] font-medium text-ink-900 mb-1">存储节点</div>
      <div className="text-[12px] text-ink-400 mb-4">
        新上传会在所有「启用」节点之间随机分流；停用只影响新上传，不影响既有文件的下载。
      </div>

      {message && (
        <div className="mb-3 rounded-md border border-hairline bg-white px-3 h-9 inline-flex items-center text-[12px] text-ink-600">
          {message}
        </div>
      )}

      {/* 添加节点表单 */}
      <div className="rounded-lg border border-hairline glass-surface p-4 mb-6 max-w-[560px]">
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
      <div className="rounded-lg border border-hairline glass-surface overflow-hidden">
        <div className="grid grid-cols-[1fr_1fr_120px_90px_130px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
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
            暂无存储节点（将回退到环境变量中的 B2 配置）
          </div>
        )}

        {rows !== null && rows.length > 0 && (
          <div className="divide-y divide-hairline">
            {rows.map((n) => (
              <div
                key={n.id}
                className="grid grid-cols-[1fr_1fr_120px_90px_130px] px-4 h-12 items-center text-[13px]"
              >
                <div className="min-w-0">
                  <span className="text-ink-900">{n.name}</span>
                  <span className="ml-2 text-[11px] text-ink-400">
                    {n.accessKeyMasked}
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
    </>
  );
}
