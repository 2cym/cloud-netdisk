export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { requirePermission } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { storageNodes } from "@/drizzle/schema";

/**
 * GET /api/admin/nodes/[id]/health
 *
 * 存储节点健康检查（轻量、只读，不修改数据库，不下载任何对象）。
 *
 * 检查项：
 * 1. 节点配置完整性：endpoint / accessKey / secretKey / bucketName 缺一不可；
 * 2. 节点端点可达性：向节点根端点发送轻量 HEAD 请求，超时 5 秒。
 *    - 不带任何认证头，不尝试访问任何桶，仅探测 TCP/HTTP 可达性；
 *    - 仅产生一次极小的 Class B 事务（可忽略），不消耗下载流量；
 *    - 端点不可达时返回 unhealthy，而非 500，方便运维定位。
 *
 * 供后台「节点管理」页面使用，一眼看出哪个节点不可达。
 */
export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const authz = await requirePermission("manage_nodes_read");
  if (!authz.ok) return authz.response;
  const { db } = authz.ctx;

  const row = await db
    .select()
    .from(storageNodes)
    .where(eq(storageNodes.id, params.id))
    .get();
  if (!row) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const checks: Record<string, { ok: boolean; detail?: string }> = {};

  // 1. 配置完整性
  const hasCompleteConfig = Boolean(
    row.endpoint?.trim() &&
      row.accessKey?.trim() &&
      row.secretKey?.trim() &&
      row.bucketName?.trim(),
  );
  checks.config = {
    ok: hasCompleteConfig,
    detail: hasCompleteConfig
      ? "配置完整"
      : "缺少 endpoint / accessKey / secretKey / bucketName 中的一项",
  };

  // 2. 端点可达性（仅在配置完整时探测）
  let reachable = false;
  let reachableDetail = "未探测（配置不完整）";
  if (hasCompleteConfig) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(row.endpoint, {
        method: "HEAD",
        signal: controller.signal,
        headers: {},
      });
      clearTimeout(timeout);
      // 4xx/5xx 均表示端点响应了，视为「可达」（只探测可达性，不探测权限）
      reachable = res.status < 500;
      reachableDetail = `HTTP ${res.status}`;
    } catch (err) {
      reachable = false;
      reachableDetail = err instanceof Error ? err.message : String(err);
    }
  }
  checks.reachable = { ok: reachable, detail: reachableDetail };

  const healthy = hasCompleteConfig && reachable;

  return NextResponse.json({
    id: row.id,
    name: row.name,
    healthy,
    checks,
  });
}
