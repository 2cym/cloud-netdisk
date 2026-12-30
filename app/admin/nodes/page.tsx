"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { ChevronDown, ShieldCheck } from "lucide-react";
import { hasPermission } from "@/lib/permissions";
import {
  DEFAULT_PROVIDER,
  S3_PROVIDERS,
  needsEndpointEdit,
  providerOf,
} from "@/lib/storage-providers";

type NodeItem = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucketName: string;
  accessKeyMasked: string;
  hasSecret: boolean;
  isActive: boolean;
  /** 是否为默认节点：新上传优先落到它（至多一个） */
  isDefault: boolean;
  usedBytes: number;
};

/**
 * 单个节点的健康检查结果（对应 GET /api/admin/nodes/[id]/health）。
 *
 * 注意：响应里**没有** endpoint / accessKey / secretKey / bucketName，
 * 密钥绝不进入前端状态。
 */
type NodeHealth = {
  healthy: boolean;
  configOk: boolean;
  reachableOk: boolean;
  detail: string;
};

const UNKNOWN_HEALTH: NodeHealth = {
  healthy: false,
  configOk: false,
  reachableOk: false,
  detail: "未检测",
};

/** 单节点超过 9GB 视为接近 B2 免费桶 10GB 上限，标红提醒 */
const NODE_WARN_BYTES = 9 * 1024 * 1024 * 1024;

function formatCapacity(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  const mb = bytes / 1024 / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// 表单默认值取自服务商预设（默认 B2）；bucketName 留空由后端从环境变量补全
const EMPTY_FORM = {
  name: "",
  endpoint: DEFAULT_PROVIDER.endpoint,
  region: DEFAULT_PROVIDER.region,
  bucketName: "",
  accessKey: "",
  secretKey: "",
};

const ERROR_TEXT: Record<string, string> = {
  node_in_use: "该节点仍有文件或上传会话引用，禁止删除（请先停用并迁移数据）",
  node_location_locked:
    "该节点已有文件引用，Endpoint 与 Bucket 不可修改（否则历史文件将指向别的桶）",
  no_changes: "没有需要保存的改动",
  missing_fields: "请填写 Access Key ID 和 Secret Access Key",
  bucket_required: "请填写 Bucket Name（非 B2 节点没有可回退的默认桶）",
  invalid_endpoint: "Endpoint 格式不正确，需以 http(s):// 开头",
  not_found: "节点不存在",
  forbidden: "无权限",
  unauthorized: "登录状态已失效，请重新登录",
  default_node_disable_blocked:
    "默认节点不能直接停用，请先切换给别的节点或取消默认",
  storage_default_node_disable_blocked:
    "默认节点不能直接停用，请先切换给别的节点或取消默认",
  default_node_delete_blocked:
    "默认节点不能直接删除，请先切换给别的节点或取消默认",
  storage_default_node_delete_blocked:
    "默认节点不能直接删除，请先切换给别的节点或取消默认",
  default_node_invalid: "停用或配置不完整的节点不能设为默认节点",
  storage_default_node_invalid: "停用或配置不完整的节点不能设为默认节点",
  storage_default_node_unavailable:
    "默认节点当前不可用（已停用或配置不完整），请先修正后再写入",
};

export default function AdminNodesPage() {
  const { data: sessionData } = useSession();
  // 只读模式：无 manage_nodes_write 时隐藏添加表单与操作按钮（服务端同样强制校验）
  const canWrite = hasPermission(
    {
      email: sessionData?.user?.email,
      role: sessionData?.user?.role,
      permissions: sessionData?.user?.permissions,
    },
    "manage_nodes_write",
  );
  const [rows, setRows] = useState<NodeItem[] | null>(null);
  const [totalUsedBytes, setTotalUsedBytes] = useState(0);
  const [unassignedBytes, setUnassignedBytes] = useState(0);
  const [form, setForm] = useState({ ...EMPTY_FORM });
  const [providerId, setProviderId] = useState(DEFAULT_PROVIDER.id);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // 编辑节点：Endpoint / Bucket 会被后端保护（有文件引用时禁止修改）
  const [editing, setEditing] = useState<NodeItem | null>(null);
  // 健康检查结果：nodeId -> 结果。按需触发（点「健康检查」按钮才探测），
  // 不在列表加载时自动发起 —— 否则每次打开页面都会对每个节点发一次 HEAD。
  const [healths, setHealths] = useState<Record<string, NodeHealth>>({});
  const [healthBusyId, setHealthBusyId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    name: "",
    endpoint: "",
    region: "",
    bucketName: "",
    accessKey: "",
    secretKey: "",
  });

  const load = useCallback(async () => {
    const res = await fetch("/api/admin/nodes", { cache: "no-store" });
    if (!res.ok) {
      setRows([]);
      return;
    }
    const data = (await res.json()) as {
      nodes: NodeItem[];
      totalUsedBytes?: number;
      unassignedBytes?: number;
    };
    setRows(data.nodes ?? []);
    setTotalUsedBytes(data.totalUsedBytes ?? 0);
    setUnassignedBytes(data.unassignedBytes ?? 0);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 切换服务商：自动填充 Endpoint/Region；自定义则清空并展开高级选项
  function changeProvider(id: string) {
    const p = providerOf(id);
    setProviderId(p.id);
    setForm((f) => ({ ...f, endpoint: p.endpoint, region: p.region }));
    // 非 B2 服务商没有可回退的默认桶，展开高级选项让用户填写 Bucket
    if (p.id !== "b2" || needsEndpointEdit(p.endpoint)) {
      setAdvancedOpen(true);
    }
  }

  async function addNode() {
    if (!form.accessKey || !form.secretKey) {
      setMessage(ERROR_TEXT.missing_fields);
      return;
    }
    if (providerId === "custom" && !form.endpoint.trim()) {
      setMessage("自定义 S3 需填写 Endpoint");
      return;
    }
    setBusy(true);
    setMessage(null);
    const res = await fetch("/api/admin/nodes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...form,
        // 名称留空由后端自动生成；endpoint/region/bucketName 留空由后端补 B2 默认值
        name: form.name.trim(),
        endpoint: form.endpoint.trim(),
        region: form.region.trim(),
        bucketName: form.bucketName.trim(),
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "添加失败");
      return;
    }
    setForm({ ...EMPTY_FORM });
    setProviderId(DEFAULT_PROVIDER.id);
    void load();
  }

  async function toggleActive(n: NodeItem) {
    setBusyId(n.id);
    setMessage(null);
    const res = await fetch(`/api/admin/nodes/${n.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isActive: !n.isActive }),
    });
    setBusyId(null);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "操作失败");
      return;
    }
    void load();
  }

  /** 设为默认 / 取消默认：后端保证至多一个默认节点 */
  async function toggleDefault(n: NodeItem) {
    setBusyId(n.id);
    setMessage(null);
    const res = await fetch(`/api/admin/nodes/${n.id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isDefault: !n.isDefault }),
    });
    setBusyId(null);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "操作失败");
      return;
    }
    setMessage(n.isDefault ? "已取消默认节点" : `「${n.name}」已设为默认节点`);
    void load();
  }

  /**
   * 健康检查：探测**这一个**节点的端点可达性。
   *
   * - 后端按 nodeId 精确定位节点，只探测该节点的 endpoint，不跨节点；
   * - 端点不可达时后端返回 200 + healthy:false（不是 500），所以这里
   *   只在 HTTP 层失败时才当作「检测失败」；
   * - 响应里没有密钥，这里也不会把任何密钥写进状态。
   */
  async function checkHealth(n: NodeItem) {
    setHealthBusyId(n.id);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/nodes/${n.id}/health`, {
        cache: "no-store",
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        setMessage(ERROR_TEXT[data?.error ?? ""] ?? "健康检查失败");
        return;
      }
      const data = (await res.json()) as {
        healthy?: boolean;
        checks?: {
          config?: { ok?: boolean; detail?: string };
          reachable?: { ok?: boolean; detail?: string };
        };
      };
      const configOk = Boolean(data.checks?.config?.ok);
      const reachableOk = Boolean(data.checks?.reachable?.ok);
      setHealths((prev) => ({
        ...prev,
        [n.id]: {
          healthy: Boolean(data.healthy),
          configOk,
          reachableOk,
          detail: data.checks?.reachable?.detail ?? data.checks?.config?.detail ?? "",
        },
      }));
    } catch {
      setMessage("健康检查失败：网络错误");
    } finally {
      setHealthBusyId(null);
    }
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

  // ---------- 编辑节点 ----------

  function openEdit(n: NodeItem) {
    setEditing(n);
    setEditForm({
      name: n.name,
      endpoint: n.endpoint,
      region: n.region,
      bucketName: n.bucketName,
      accessKey: "",
      secretKey: "",
    });
    setMessage(null);
  }

  async function saveEdit() {
    if (!editing) return;
    setBusyId(editing.id);
    setMessage(null);

    // 密钥留空 = 不修改；endpoint / bucket 仅在真正改动时才提交
    const payload: Record<string, string> = { name: editForm.name.trim() };
    if (editForm.region.trim()) payload.region = editForm.region.trim();
    if (editForm.accessKey.trim()) payload.accessKey = editForm.accessKey.trim();
    if (editForm.secretKey) payload.secretKey = editForm.secretKey;
    if (editForm.endpoint.trim() !== editing.endpoint) {
      payload.endpoint = editForm.endpoint.trim();
    }
    if (editForm.bucketName.trim() !== editing.bucketName) {
      payload.bucketName = editForm.bucketName.trim();
    }

    const res = await fetch(`/api/admin/nodes/${editing.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    setBusyId(null);
    if (!res.ok) {
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      setMessage(ERROR_TEXT[data?.error ?? ""] ?? "保存失败");
      return;
    }
    setEditing(null);
    setMessage("节点已更新");
    void load();
  }

  return (
    <>
      <div className="text-[14px] font-medium text-ink-900 mb-1">存储节点</div>
      <div className="text-[12px] text-ink-400 mb-4">
        新上传会在所有「启用」节点之间随机分流；若设置了默认节点，则优先落到默认节点。
        停用只影响新上传，不影响既有文件的下载；默认节点需先切换或取消默认才能停用/删除。
      </div>

      {/* 容量总览 */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
        <div className="rounded-2xl bg-white border border-hairline px-4 py-3">
          <div className="text-[12px] text-ink-400 mb-1">全站已用容量</div>
          <div className="text-[20px] font-medium text-ink-900 tabular-nums">
            {formatCapacity(totalUsedBytes)}
          </div>
        </div>
        <div className="rounded-2xl bg-white border border-hairline px-4 py-3">
          <div className="text-[12px] text-ink-400 mb-1">激活节点</div>
          <div className="text-[20px] font-medium text-ink-900 tabular-nums">
            {rows ? rows.filter((n) => n.isActive).length : "—"}
            <span className="text-[13px] text-ink-400"> / {rows ? rows.length : "—"}</span>
          </div>
        </div>
        <div className="rounded-2xl bg-white border border-hairline px-4 py-3">
          <div className="text-[12px] text-ink-400 mb-1">默认桶（无节点归属）</div>
          <div className="text-[20px] font-medium text-ink-900 tabular-nums">
            {formatCapacity(unassignedBytes)}
          </div>
        </div>
      </div>

      {message && (
        <div className="mb-3 rounded-md border border-hairline bg-white px-3 h-9 inline-flex items-center text-[12px] text-ink-600">
          {message}
        </div>
      )}
      {!canWrite && (
        <div className="mb-3 rounded-md border border-hairline bg-white px-3 h-9 inline-flex items-center gap-1.5 text-[12px] text-ink-500">
          <ShieldCheck className="size-3.5" strokeWidth={1.8} />
          当前为只读权限，操作已隐藏
        </div>
      )}

      {/* 添加节点表单（仅读写权限可见） */}
      {canWrite && (
        <div className="rounded-2xl border border-hairline bg-white p-4 mb-6 w-full max-w-[560px] min-w-0">
          <div className="text-[13px] font-medium text-ink-700 mb-1">添加节点</div>
          <div className="text-[12px] text-ink-400 mb-3">
            请选择服务商并填入 Access Key 和 Secret Key，系统会自动配置 Endpoint。
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="col-span-2 block">
              <span className="text-[12px] text-ink-500">节点名称（可选）</span>
              <input
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="留空自动生成，如 B2-节点-1717000000000"
              />
            </label>
            <label className="col-span-2 block">
              <span className="text-[12px] text-ink-500">服务商</span>
              <select
                value={providerId}
                onChange={(e) => changeProvider(e.target.value)}
                className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px] bg-white"
              >
                {S3_PROVIDERS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] text-ink-400">
                {providerOf(providerId).hint}
              </span>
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

          {/* 高级选项：自定义 Endpoint / Region / Bucket */}
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="mt-3 inline-flex items-center gap-1 text-[12px] text-ink-500 hover:text-ink-700 transition"
          >
            <ChevronDown
              className={`size-3.5 transition-transform ${advancedOpen ? "rotate-180" : ""}`}
              strokeWidth={1.8}
            />
            高级选项（自定义 Endpoint / Region / Bucket）
          </button>
          {advancedOpen && (
            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg border border-dashed border-hairline bg-ink-50/50 p-3">
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Endpoint</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px] bg-white"
                  value={form.endpoint}
                  onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
                  placeholder="https://s3.example.com"
                />
              </label>
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Region</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px] bg-white"
                  value={form.region}
                  onChange={(e) => setForm({ ...form, region: e.target.value })}
                  placeholder="us-east-1"
                />
              </label>
              <label className="col-span-2 block">
                <span className="text-[12px] text-ink-500">Bucket Name</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px] bg-white"
                  value={form.bucketName}
                  onChange={(e) => setForm({ ...form, bucketName: e.target.value })}
                  placeholder={
                    providerId === "b2"
                      ? "留空自动使用系统默认 B2 桶"
                      : "填写该服务商控制台中的 Bucket 名称"
                  }
                />
              </label>
            </div>
          )}

          <button
            onClick={addNode}
            disabled={busy}
            className="mt-3 h-8 px-4 rounded-md bg-ink-900 text-white text-[13px] hover:bg-ink-800 transition disabled:opacity-40"
          >
            {busy ? "添加中…" : "添加节点"}
          </button>
        </div>
      )}

      {/* 节点列表 */}
      <div className="rounded-2xl border border-hairline bg-white overflow-x-auto admin-scroll">
        <div className="grid grid-cols-[1fr_1fr_110px_90px_80px_240px] px-4 h-9 items-center border-b border-hairline text-[12px] text-ink-500">
          <span>节点</span>
          <span>Endpoint</span>
          <span>Bucket</span>
          <span>已用容量</span>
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
                className="grid grid-cols-[1fr_1fr_110px_90px_80px_240px] px-4 h-12 items-center text-[13px]"
              >
                <div className="min-w-0">
                  <span className="text-ink-900">{n.name}</span>
                  <span className="ml-2 text-[11px] text-ink-400">
                    {n.accessKeyMasked}
                  </span>
                </div>
                <span className="truncate text-[12px] text-ink-500">{n.endpoint}</span>
                <span className="text-[12px] text-ink-400">{n.bucketName}</span>
                <span
                  className={
                    n.usedBytes > NODE_WARN_BYTES
                      ? "text-[12px] text-red-600 tabular-nums"
                      : "text-[12px] text-ink-500 tabular-nums"
                  }
                  title={
                    n.usedBytes > NODE_WARN_BYTES
                      ? "已接近免费桶 10GB 上限，请及时扩容或迁移"
                      : undefined
                  }
                >
                  {formatCapacity(n.usedBytes)}
                </span>
                <span className="text-[12px]">
                  {n.isActive ? (
                    <span className="text-green-600">启用</span>
                  ) : (
                    <span className="text-ink-400">停用</span>
                  )}
                  {n.isDefault && (
                    <span className="ml-1 rounded bg-ink-900 px-1 text-[10px] leading-4 text-white">
                      默认
                    </span>
                  )}
                  {healths[n.id] && (
                    <span
                      className={
                        healths[n.id].healthy
                          ? "ml-1 rounded bg-green-50 px-1 text-[10px] leading-4 text-green-700"
                          : "ml-1 rounded bg-red-50 px-1 text-[10px] leading-4 text-red-700"
                      }
                      title={healths[n.id].detail}
                    >
                      {healths[n.id].healthy ? "健康" : "异常"}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-1">
                  {/*
                    健康检查：只读权限也能用（后端要求 manage_nodes_read），
                    因此放在 canWrite 分支之外 —— 只读管理员同样需要看到
                    哪个节点不可达。
                  */}
                  <button
                    onClick={() => checkHealth(n)}
                    disabled={healthBusyId === n.id}
                    title="探测该节点的端点可达性（只探测本节点，不跨节点）"
                    className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition disabled:opacity-40"
                  >
                    {healthBusyId === n.id ? "检测中" : "健康检查"}
                  </button>
                  {canWrite ? (
                    <>
                      <button
                        onClick={() => openEdit(n)}
                        disabled={busyId === n.id}
                        className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition disabled:opacity-40"
                      >
                        编辑
                      </button>
                      <button
                        onClick={() => toggleDefault(n)}
                        disabled={busyId === n.id || (!n.isDefault && !n.isActive)}
                        title={
                          !n.isDefault && !n.isActive
                            ? "停用的节点不能设为默认节点"
                            : n.isDefault
                              ? "取消默认"
                              : "设为默认节点：新上传优先落到它"
                        }
                        className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition disabled:opacity-40"
                      >
                        {n.isDefault ? "取消默认" : "设为默认"}
                      </button>
                      <button
                        onClick={() => toggleActive(n)}
                        disabled={busyId === n.id || n.isDefault}
                        title={n.isDefault ? "默认节点不能直接停用，请先切换或取消默认" : undefined}
                        className="h-7 px-2 rounded-md text-[12px] border border-hairline text-ink-600 hover:bg-ink-50 transition disabled:opacity-40"
                      >
                        {n.isActive ? "停用" : "启用"}
                      </button>
                      <button
                        onClick={() => removeNode(n)}
                        disabled={busyId === n.id || n.isDefault}
                        title={n.isDefault ? "默认节点不能直接删除，请先切换或取消默认" : undefined}
                        className="h-7 px-2 rounded-md text-[12px] border border-red-200 text-red-600 hover:bg-red-50 transition disabled:opacity-40"
                      >
                        删除
                      </button>
                    </>
                  ) : (
                    <span className="text-[12px] text-ink-300">—</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 编辑节点弹层 */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4">
          <div className="w-full max-w-[520px] rounded-2xl border border-hairline bg-white p-5">
            <div className="text-[14px] font-medium text-ink-900 mb-1">
              编辑节点「{editing.name}」
            </div>
            <div className="text-[12px] text-ink-400 mb-4">
              Endpoint 与 Bucket 决定对象实际存放位置；若该节点已有文件引用，后端会拒绝修改这两项。
              Access Key / Secret Key 留空表示不修改（用于密钥轮换）。
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="col-span-2 block">
                <span className="text-[12px] text-ink-500">节点名称</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.name}
                  onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                />
              </label>
              <label className="col-span-2 block">
                <span className="text-[12px] text-ink-500">Endpoint</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.endpoint}
                  onChange={(e) => setEditForm({ ...editForm, endpoint: e.target.value })}
                />
              </label>
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Region</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.region}
                  onChange={(e) => setEditForm({ ...editForm, region: e.target.value })}
                />
              </label>
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Bucket Name</span>
                <input
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.bucketName}
                  onChange={(e) => setEditForm({ ...editForm, bucketName: e.target.value })}
                />
              </label>
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Access Key ID</span>
                <input
                  placeholder="留空不修改"
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.accessKey}
                  onChange={(e) => setEditForm({ ...editForm, accessKey: e.target.value })}
                />
              </label>
              <label className="col-span-1 block">
                <span className="text-[12px] text-ink-500">Secret Access Key</span>
                <input
                  type="password"
                  placeholder="留空不修改"
                  className="mt-1 w-full h-8 px-2 rounded-md border border-hairline text-[13px]"
                  value={editForm.secretKey}
                  onChange={(e) => setEditForm({ ...editForm, secretKey: e.target.value })}
                />
              </label>
            </div>

            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                onClick={() => setEditing(null)}
                className="h-8 px-3 rounded-md border border-hairline text-[13px] text-ink-600 hover:bg-ink-50 transition"
              >
                取消
              </button>
              <button
                onClick={saveEdit}
                disabled={busyId === editing.id}
                className="h-8 px-4 rounded-md bg-ink-900 text-white text-[13px] hover:bg-ink-800 transition disabled:opacity-40"
              >
                {busyId === editing.id ? "保存中…" : "保存"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
