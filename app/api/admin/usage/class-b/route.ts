import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { requirePermission } from "@/lib/authz";
import { getDb, type Env } from "@/lib/db";
import {
  readSnapshot,
  runMonitor,
  trackingEnabled,
  utcDay,
  writeOfficialCounter,
} from "@/lib/b2-usage";

export const runtime = "nodejs";

/**
 * B2 Class B 事务监控（管理端只读 + 官方读数录入）。
 *
 * - GET  → 当前用量快照、四级状态、预计耗尽时间、告警记录
 * - POST → action=record_official：录入 B2 控制台读数（官方计量）
 *         action=evaluate：跑一次评估并按去重规则落告警
 *
 * 权限（读写分离）：
 * - GET  用 `manage_nodes_read`（只读管理员可查看用量快照）；
 * - POST 用 `manage_nodes_write`——POST 会**写库**（b2_official_counters /
 *   b2_alert_state / b2_alert_events），必须具备写权限。
 *
 * 修复记录（第四阶段安全审计 S-1）：此前 POST 误用 `manage_nodes_read`，
 * 导致只读管理员可以写入官方计量表（按 day 主键覆盖式），污染唯一与账单
 * 对齐的数据源，使告警判级失真。现已与全仓库其它管理写接口保持一致。
 */
export async function GET() {
  const authz = await requirePermission("manage_nodes_read");
  if (!authz.ok) return authz.response;

  const snapshot = await readSnapshot(authz.ctx.e);
  return NextResponse.json(snapshot);
}

export async function POST(req: Request) {
  const authz = await requirePermission("manage_nodes_write");
  if (!authz.ok) return authz.response;
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const body = (await req.json().catch(() => null)) as {
    action?: string;
    classB?: number;
    bytesDownloaded?: number;
    day?: string;
    source?: string;
  } | null;

  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }

  const now = Date.now();

  if (body.action === "record_official") {
    const classB = Number(body.classB);
    if (!Number.isFinite(classB) || classB < 0) {
      return NextResponse.json({ error: "invalid_class_b" }, { status: 400 });
    }
    const bytesDownloaded =
      body.bytesDownloaded === undefined || body.bytesDownloaded === null
        ? null
        : Number(body.bytesDownloaded);
    if (bytesDownloaded !== null && (!Number.isFinite(bytesDownloaded) || bytesDownloaded < 0)) {
      return NextResponse.json({ error: "invalid_bytes" }, { status: 400 });
    }

    const day = body.day && /^\d{4}-\d{2}-\d{2}$/.test(body.day) ? body.day : utcDay(now);
    const db = getDb(e);
    await writeOfficialCounter(
      db,
      {
        day,
        classB: Math.floor(classB),
        bytesDownloaded: bytesDownloaded === null ? null : Math.floor(bytesDownloaded),
        source: body.source ?? "b2-console",
        recordedBy: authz.ctx.email,
      },
      now,
    );

    // 录入后立即评估一次，让告警不必等到下一次手动触发
    const result = await runMonitor(e, now);
    return NextResponse.json({
      ok: true,
      recorded: { day, classB: Math.floor(classB) },
      notifications: result.notifications,
      snapshot: result.snapshot,
    });
  }

  if (body.action === "evaluate") {
    const result = await runMonitor(e, now);
    return NextResponse.json({
      ok: true,
      notifications: result.notifications,
      snapshot: result.snapshot,
    });
  }

  return NextResponse.json({ error: "unknown_action" }, { status: 400 });
}

/**
 * 供前端判断是否需要提示「应用侧埋点未开启」。
 *
 * 权限：与 GET 同为 `manage_nodes_read`。
 * 修复记录（第四阶段安全审计 S-3）：此前 HEAD **完全没有鉴权**，
 * 任何人都能通过这一个接口得知「埋点开关是否开启」（1 bit）。
 * 虽然不涉及业务数据、节点配置或密钥，但它位于管理路由上，
 * 无鉴权的管理端点不该存在——因此与 GET 对齐。
 */
export async function HEAD() {
  const authz = await requirePermission("manage_nodes_read");
  if (!authz.ok) return authz.response;

  const { env } = await getCloudflareContext({ async: true });
  return new Response(null, {
    status: trackingEnabled(env) ? 204 : 503,
    headers: { "x-b2-usage-tracking": trackingEnabled(env) ? "on" : "off" },
  });
}
