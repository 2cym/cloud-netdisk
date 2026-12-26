/**
 * B2 Class B 事务监控的 IO 层（计数器、官方读数、告警记录）。
 *
 * 纯判定逻辑在 lib/class-b-monitor.ts；这里只负责「存取」。
 *
 * 三种数据来源在本模块严格分开，任何一处都不允许把应用计数
 * 表述成 B2 账单的精确计数：
 *   - b2_usage_hourly      应用自身请求计数（观测值）
 *   - b2_official_counters 官方账户计量（人工录入的控制台读数）
 *   - 告警评估              以官方读数优先，缺失时退回应用估算
 */
import { sql } from "drizzle-orm";
import { and, eq } from "drizzle-orm";
import { getDb, type Db, type Env } from "@/lib/db";
import {
  b2AlertEvents,
  b2AlertState,
  b2OfficialCounters,
  b2UsageHourly,
} from "@/drizzle/schema";
import {
  decideAlert,
  evaluateClassB,
  formatAlertMessage,
  mergeDelta,
  resolveThresholds,
  summarizeUsage,
  type AlertKind,
  type AlertState,
  type ClassBEvaluation,
  type ClassBThresholds,
  type DailyUsage,
  type HourlyRow,
  type OfficialReading,
  type UsageDelta,
} from "@/lib/class-b-monitor";

export type { ClassBEvaluation, ClassBThresholds, DailyUsage, OfficialReading };

/** UTC 日期字符串。 */
export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** UTC 小时。 */
export function utcHour(now: number): number {
  return new Date(now).getUTCHours();
}

/**
 * 应用侧埋点是否启用。
 *
 * 默认**关闭**：开启意味着每个 B2 操作都要多一次 D1 写入，
 * 属于会改变生产运行特征的动作，必须由运维显式开启
 * （设置 B2_USAGE_TRACKING=true 并重新部署）。
 * 无论开关如何，**官方计量录入**与**告警评估**都可用。
 */
export function trackingEnabled(env: any): boolean {
  return String(env?.B2_USAGE_TRACKING ?? "").toLowerCase() === "true";
}

/** 从环境变量读取阈值覆盖项。 */
export function thresholdsFromEnv(env: any): ClassBThresholds {
  const num = (v: any) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return resolveThresholds({
    dailyQuota: num(env?.B2_CLASS_B_DAILY_QUOTA),
    warnRatio: num(env?.B2_CLASS_B_WARN_RATIO),
    highRatio: num(env?.B2_CLASS_B_HIGH_RATIO),
    criticalRatio: num(env?.B2_CLASS_B_CRITICAL_RATIO),
    exhaustionHorizonHours: num(env?.B2_CLASS_B_EXHAUSTION_HORIZON_HOURS),
    criticalHorizonHours: num(env?.B2_CLASS_B_CRITICAL_HORIZON_HOURS),
    anomalyMultiplier: num(env?.B2_CLASS_B_ANOMALY_MULTIPLIER),
    anomalyMinAbsolute: num(env?.B2_CLASS_B_ANOMALY_MIN_ABSOLUTE),
    anomalyBaselineHours: num(env?.B2_CLASS_B_ANOMALY_BASELINE_HOURS),
    alertCooldownMinutes: num(env?.B2_CLASS_B_ALERT_COOLDOWN_MINUTES),
  });
}

/**
 * 立即写入一次 B2 操作（不走内存缓冲）。
 *
 * 用于测试与「必须立刻落盘」的场合（例如每日定时任务收尾）。
 * 应用侧热路径走的是 trackOperation（内存缓冲）。
 */
export async function recordOperation(env: Env, delta: UsageDelta, now = Date.now()): Promise<void> {
  const db = getDb(env);
  const day = utcDay(now);
  const hour = utcHour(now);
  await db.run(sql`
    INSERT INTO b2_usage_hourly (
      day, hour, proxied_downloads, direct_redirects, uploads, deletes,
      copies, multipart_ops, bytes_proxied, bytes_direct_estimated, updated_at
    ) VALUES (
      ${day}, ${hour},
      ${delta.proxiedDownloads ?? 0}, ${delta.directRedirects ?? 0},
      ${delta.uploads ?? 0}, ${delta.deletes ?? 0},
      ${delta.copies ?? 0}, ${delta.multipartOps ?? 0},
      ${delta.bytesProxied ?? 0}, ${delta.bytesDirectEstimated ?? 0},
      ${now}
    )
    ON CONFLICT(day, hour) DO UPDATE SET
      proxied_downloads = proxied_downloads + excluded.proxied_downloads,
      direct_redirects = direct_redirects + excluded.direct_redirects,
      uploads = uploads + excluded.uploads,
      deletes = deletes + excluded.deletes,
      copies = copies + excluded.copies,
      multipart_ops = multipart_ops + excluded.multipart_ops,
      bytes_proxied = bytes_proxied + excluded.bytes_proxied,
      bytes_direct_estimated = bytes_direct_estimated + excluded.bytes_direct_estimated,
      updated_at = excluded.updated_at
  `);
}

/**
 * 应用侧计数的内存缓冲。
 *
 * 为什么缓冲而不是每个 B2 操作都直接写 D1：
 * 直接写会给每次下载/上传增加一次 D1 往返（可观测的延迟变化），
 * 而用量监控对精度要求并不高（分钟级足够）。
 * 代价是 isolate 被回收时未落盘的增量会丢失，
 * 因此缓冲会在三个时机被强制冲刷：
 *   1. 管理 API 查询前（保证运维看到的永远是最新值）
 *   2. 每日定时清理任务结束时
 *   3. 缓冲条目数达到 FLUSH_THRESHOLD（自动冲刷）
 */
const pending = new Map<string, { day: string; hour: number; delta: Required<UsageDelta> }>();

/** 缓冲条目达到该数量即自动冲刷。 */
const FLUSH_THRESHOLD = 25;

/**
 * 记录一次 B2 操作（同步写入内存缓冲，不产生数据库往返）。
 *
 * 绝不会抛错：计数失败只是「少了一个观测点」，
 * 不能把用户的下载/上传带崩。
 */
export function trackOperation(env: Env, delta: UsageDelta, now = Date.now()): void {
  if (!trackingEnabled(env)) return;
  try {
    const day = utcDay(now);
    const hour = utcHour(now);
    const key = `${day}#${hour}`;
    const cur = pending.get(key);
    const merged = mergeDelta(cur?.delta ?? {}, delta);
    pending.set(key, { day, hour, delta: merged });
    if (pending.size >= FLUSH_THRESHOLD) {
      void flushUsage(env).catch((err) => {
        console.error("[b2-usage] 自动冲刷失败（不影响主流程）:", err);
      });
    }
  } catch (err) {
    console.error("[b2-usage] 计数记录失败（不影响主流程）:", err);
  }
}

/** 把内存缓冲里的计数写入 D1（并清空缓冲）。 */
export async function flushUsage(env: Env, now = Date.now()): Promise<number> {
  if (pending.size === 0) return 0;
  const entries = [...pending.values()];
  pending.clear();
  const db = getDb(env);
  for (const entry of entries) {
    const d = entry.delta;
    await db.run(sql`
      INSERT INTO b2_usage_hourly (
        day, hour, proxied_downloads, direct_redirects, uploads, deletes,
        copies, multipart_ops, bytes_proxied, bytes_direct_estimated, updated_at
      ) VALUES (
        ${entry.day}, ${entry.hour},
        ${d.proxiedDownloads}, ${d.directRedirects}, ${d.uploads}, ${d.deletes},
        ${d.copies}, ${d.multipartOps},
        ${d.bytesProxied}, ${d.bytesDirectEstimated}, ${now}
      )
      ON CONFLICT(day, hour) DO UPDATE SET
        proxied_downloads = proxied_downloads + excluded.proxied_downloads,
        direct_redirects = direct_redirects + excluded.direct_redirects,
        uploads = uploads + excluded.uploads,
        deletes = deletes + excluded.deletes,
        copies = copies + excluded.copies,
        multipart_ops = multipart_ops + excluded.multipart_ops,
        bytes_proxied = bytes_proxied + excluded.bytes_proxied,
        bytes_direct_estimated = bytes_direct_estimated + excluded.bytes_direct_estimated,
        updated_at = excluded.updated_at
    `);
  }
  return entries.length;
}

/** 读取某天的逐小时计数。 */
export async function readHourlyRows(db: Db, day: string): Promise<HourlyRow[]> {
  const rows = await db.select().from(b2UsageHourly).where(eq(b2UsageHourly.day, day)).all();
  return rows.map((r) => ({
    hour: r.hour,
    proxiedDownloads: r.proxiedDownloads,
    directRedirects: r.directRedirects,
    uploads: r.uploads,
    deletes: r.deletes,
    copies: r.copies,
    multipartOps: r.multipartOps,
    bytesProxied: r.bytesProxied,
    bytesDirectEstimated: r.bytesDirectEstimated,
  }));
}

/** 读取官方计量读数。 */
export async function readOfficialCounter(db: Db, day: string): Promise<OfficialReading | null> {
  const row = await db
    .select()
    .from(b2OfficialCounters)
    .where(eq(b2OfficialCounters.day, day))
    .get();
  if (!row) return null;
  return {
    day: row.day,
    classB: row.classB,
    bytesDownloaded: row.bytesDownloaded,
    source: row.source,
    recordedBy: row.recordedBy,
    recordedAt: row.recordedAt,
  };
}

/** 写入（覆盖）官方计量读数。 */
export async function writeOfficialCounter(
  db: Db,
  reading: { day: string; classB: number; bytesDownloaded?: number | null; source?: string | null; recordedBy?: string | null },
  now = Date.now(),
): Promise<void> {
  await db
    .insert(b2OfficialCounters)
    .values({
      day: reading.day,
      classB: reading.classB,
      bytesDownloaded: reading.bytesDownloaded ?? null,
      source: reading.source ?? "b2-console",
      recordedBy: reading.recordedBy ?? null,
      recordedAt: now,
    })
    .onConflictDoUpdate({
      target: b2OfficialCounters.day,
      set: {
        classB: reading.classB,
        bytesDownloaded: reading.bytesDownloaded ?? null,
        source: reading.source ?? "b2-console",
        recordedBy: reading.recordedBy ?? null,
        recordedAt: now,
      },
    })
    .run();
}

/** 读取告警去重状态。 */
export async function readAlertState(db: Db, key: string): Promise<AlertState | null> {
  const row = await db.select().from(b2AlertState).where(eq(b2AlertState.key, key)).get();
  if (!row) return null;
  return {
    key: row.key,
    level: row.level as AlertState["level"],
    lastNotifiedAt: row.lastNotifiedAt,
    notifyCount: row.notifyCount,
    updatedAt: row.updatedAt,
  };
}

/** 写入告警去重状态。 */
export async function writeAlertState(db: Db, state: AlertState): Promise<void> {
  await db
    .insert(b2AlertState)
    .values({
      key: state.key,
      level: state.level,
      lastNotifiedAt: state.lastNotifiedAt,
      notifyCount: state.notifyCount,
      updatedAt: state.updatedAt,
    })
    .onConflictDoUpdate({
      target: b2AlertState.key,
      set: {
        level: state.level,
        lastNotifiedAt: state.lastNotifiedAt,
        notifyCount: state.notifyCount,
        updatedAt: state.updatedAt,
      },
    })
    .run();
}

/** 写入一条告警事件。 */
export async function insertAlertEvent(
  db: Db,
  event: {
    id: string;
    day: string;
    kind: AlertKind;
    level: string;
    reason: string;
    message: string;
    snapshot?: unknown;
    createdAt: number;
  },
): Promise<void> {
  await db
    .insert(b2AlertEvents)
    .values({
      id: event.id,
      day: event.day,
      kind: event.kind,
      level: event.level,
      reason: event.reason,
      message: event.message,
      snapshot: event.snapshot ? JSON.stringify(event.snapshot) : null,
      createdAt: event.createdAt,
    })
    .run();
}

/** 读取某天的告警事件（倒序）。 */
export async function readAlertEvents(db: Db, day: string, limit = 50) {
  return await db
    .select()
    .from(b2AlertEvents)
    .where(eq(b2AlertEvents.day, day))
    .orderBy(sql`${b2AlertEvents.createdAt} DESC`)
    .limit(limit)
    .all();
}

/** 监控快照：用量 + 评估 + 告警状态。 */
export type MonitorSnapshot = {
  day: string;
  quota: number;
  thresholds: ClassBThresholds;
  trackingEnabled: boolean;
  usage: DailyUsage;
  official: OfficialReading | null;
  evaluation: ClassBEvaluation;
  alerts: {
    state: { threshold: AlertState | null; anomaly: AlertState | null };
    events: {
      id: string;
      kind: string;
      level: string;
      reason: string;
      message: string;
      createdAt: number;
    }[];
  };
  /** 数据来源声明（前端/文档必须原样展示，不得简化） */
  sourceNote: string;
};

/** 读取监控快照（只读，不产生副作用；但会先把内存缓冲冲刷，保证读到的数是最新的）。 */
export async function readSnapshot(env: Env, now = Date.now()): Promise<MonitorSnapshot> {
  const db = getDb(env);
  // 先冲刷内存缓冲：运维看到的必须是最新计数，而不是「上次冲刷时的快照」
  await flushUsage(env, now);
  const day = utcDay(now);
  const thresholds = thresholdsFromEnv(env);
  const rows = await readHourlyRows(db, day);
  const usage = summarizeUsage(day, rows);
  const official = await readOfficialCounter(db, day);
  const evaluation = evaluateClassB({ usage, thresholds, now, official });
  const events = await readAlertEvents(db, day);

  return {
    day,
    quota: thresholds.dailyQuota,
    thresholds,
    trackingEnabled: trackingEnabled(env),
    usage,
    official,
    evaluation,
    alerts: {
      state: {
        threshold: await readAlertState(db, "threshold"),
        anomaly: await readAlertState(db, "anomaly"),
      },
      events: events.map((e) => ({
        id: e.id,
        kind: e.kind,
        level: e.level,
        reason: e.reason,
        message: e.message,
        createdAt: e.createdAt,
      })),
    },
    sourceNote:
      "official（官方账户计量）= B2 控制台「每天 B 班交易」人工读数（唯一与账单对齐的数字）；" +
      "app-observed（应用自身请求计数）= Worker 自己向 B2 发起的请求数（观测值）；" +
      "app-estimate（估算值）= 观测值 + 直传下载估算（**估算**，不等于账单计数）。",
  };
}

/**
 * 运行一次评估并按去重规则落告警。
 *
 * 返回本次实际产生的通知（可能为空）。
 * 通知渠道目前只有：告警事件表 + Worker 日志。
 * **不内置任何外部付费告警服务对接**（不擅自启用）。
 */
export async function runMonitor(
  env: Env,
  now = Date.now(),
): Promise<{ snapshot: MonitorSnapshot; notifications: { kind: AlertKind; level: string; reason: string; message: string }[] }> {
  const db = getDb(env);
  const day = utcDay(now);
  const thresholds = thresholdsFromEnv(env);
  const rows = await readHourlyRows(db, day);
  const usage = summarizeUsage(day, rows);
  const official = await readOfficialCounter(db, day);
  const evaluation = evaluateClassB({ usage, thresholds, now, official });

  const notifications: { kind: AlertKind; level: string; reason: string; message: string }[] = [];

  // 1) 阈值告警
  {
    const prev = await readAlertState(db, "threshold");
    const decision = decideAlert(prev, evaluation.level, "threshold", now, thresholds);
    await writeAlertState(db, decision.nextState);
    if (decision.shouldNotify) {
      const message = formatAlertMessage("threshold", evaluation.level, evaluation);
      await insertAlertEvent(db, {
        id: crypto.randomUUID(),
        day,
        kind: "threshold",
        level: evaluation.level,
        reason: decision.reason,
        message,
        snapshot: {
          used: evaluation.used,
          quota: evaluation.quota,
          ratio: evaluation.ratio,
          source: evaluation.source,
          hoursToExhaustion: evaluation.hoursToExhaustion,
        },
        createdAt: now,
      });
      console.error(`[b2-class-b] ${message}`);
      notifications.push({
        kind: "threshold",
        level: evaluation.level,
        reason: decision.reason,
        message,
      });
    }
  }

  // 2) 异常增长告警（与阈值告警互不抑制）
  {
    const anomalyLevel = evaluation.anomaly?.detected ? "high" : "normal";
    const prev = await readAlertState(db, "anomaly");
    const decision = decideAlert(prev, anomalyLevel, "anomaly", now, thresholds);
    await writeAlertState(db, decision.nextState);
    if (decision.shouldNotify) {
      const message = formatAlertMessage("anomaly", anomalyLevel, evaluation);
      await insertAlertEvent(db, {
        id: crypto.randomUUID(),
        day,
        kind: "anomaly",
        level: anomalyLevel,
        reason: decision.reason,
        message,
        snapshot: evaluation.anomaly,
        createdAt: now,
      });
      console.error(`[b2-class-b] ${message}`);
      notifications.push({ kind: "anomaly", level: anomalyLevel, reason: decision.reason, message });
    }
  }

  const snapshot = await readSnapshot(env, now);
  return { snapshot, notifications };
}

/** 便于测试/调用方直接操作 db。 */
export { getDb };
export type { Db };
export { b2UsageHourly, b2OfficialCounters, b2AlertEvents, b2AlertState };
export const __testing = { and, eq };
