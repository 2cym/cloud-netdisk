/**
 * B2 Class B 事务监控：阈值判定与告警决策（纯函数层，无 IO）。
 *
 * 这一层刻意不碰数据库、不碰网络、不碰时钟：
 * 「用量是多少」「算不算超阈值」「该不该再报一次警」必须能被单元测试逐条钉死，
 * 否则监控本身就成了一个不可信的东西。
 *
 * 数据来源分级（全模块统一口径，**不得混用**）：
 *   1. 官方账户计量（official）
 *      B2 控制台「每天 B 班交易」计数器的当日读数。
 *      这是唯一与 B2 账单对齐的数字，但**没有公开 API**，只能人工读取后录入。
 *   2. 应用自身请求计数（app-observed）
 *      Worker 自己向 B2 发起的请求次数（下载/上传/删除）。
 *      这是**观测值**，不等于账单计数：直传下载由浏览器完成 B2 GET，
 *      Worker 只能看到「签发了一张预签名 URL」。
 *   3. 估算值（app-estimated）
 *      应用计数 + 直传下载估算。用于趋势与异常检测，
 *      **不能**表述为「B2 账单的 Class B 精确计数」。
 */

/** 四级状态。 */
export type UsageLevel = "normal" | "near" | "high" | "exhausted";

export const LEVEL_ORDER: Record<UsageLevel, number> = {
  normal: 0,
  near: 1,
  high: 2,
  exhausted: 3,
};

export const LEVEL_LABELS: Record<UsageLevel, string> = {
  normal: "正常",
  near: "接近阈值",
  high: "高风险",
  exhausted: "预计耗尽",
};

/** 可配置阈值。 */
export type ClassBThresholds = {
  /**
   * 每日 Class B 计数阈值 —— **只是默认告警阈值，不是 B2 的账单限额**。
   *
   * 【重要】这里曾经写着「B2 免费档实测：2500 次/日」，那是**旧计费模型**的说法，
   * 与官方现行口径矛盾：Backblaze 现行定价页把 `GetObject` / `HeadObject` 等
   * 明确列为 **Class B 免费**；「每天前 2,500 次免费、之后 $0.004/10,000 次」
   * 说的是 **Class D（Outbound Calls / Event Notification）**，不是 Class B。
   *
   * 因此 2500 这个数字**不与 B2 账单强制绑定**，只是一个便于起步的告警线。
   * 运维可用环境变量 `B2_CLASS_B_DAILY_QUOTA` 覆盖它。
   *
   * 详见 research/phase10-a-b2-static-analysis.md 第二节。
   */
  dailyQuota: number;
  /** 接近阈值：占配额比例 */
  warnRatio: number;
  /** 高风险阈值：占配额比例 */
  highRatio: number;
  /** 预计耗尽阈值：占配额比例 */
  criticalRatio: number;
  /** 高风险：预计在多少小时内耗尽即判为高风险 */
  exhaustionHorizonHours: number;
  /** 预计耗尽：预计在多少小时内耗尽即判为预计耗尽 */
  criticalHorizonHours: number;
  /** 异常增长：最新小时计数超过基线多少倍 */
  anomalyMultiplier: number;
  /** 异常增长：绝对值门槛（低于该值不报，避免小流量抖动） */
  anomalyMinAbsolute: number;
  /** 异常增长：基线窗口小时数 */
  anomalyBaselineHours: number;
  /** 同级重复告警的冷却时间（分钟） */
  alertCooldownMinutes: number;
};

export const DEFAULT_THRESHOLDS: ClassBThresholds = {
  dailyQuota: 2500,
  warnRatio: 0.6,
  highRatio: 0.8,
  criticalRatio: 0.95,
  exhaustionHorizonHours: 24,
  criticalHorizonHours: 2,
  anomalyMultiplier: 3,
  anomalyMinAbsolute: 20,
  anomalyBaselineHours: 6,
  alertCooldownMinutes: 60,
};

/** 应用侧计数增量。 */
export type UsageDelta = {
  /** Worker 发起并完成的下载（中转） */
  proxiedDownloads?: number;
  /** Worker 签发的直传预签名 URL 数（浏览器侧的 B2 GET 属**估算**） */
  directRedirects?: number;
  /** 对象上传（含分片单块） */
  uploads?: number;
  /** 对象删除 */
  deletes?: number;
  /** 服务端复制 */
  copies?: number;
  /** 分片管理操作（init / complete / abort） */
  multipartOps?: number;
  /** 中转传输字节（观测） */
  bytesProxied?: number;
  /** 直传字节（估算，来自文件大小） */
  bytesDirectEstimated?: number;
};

/** 一小时的计数行。 */
export type HourlyRow = {
  hour: number;
  proxiedDownloads: number;
  directRedirects: number;
  uploads: number;
  deletes: number;
  copies: number;
  multipartOps: number;
  bytesProxied: number;
  bytesDirectEstimated: number;
};

/** 一天的汇总。 */
export type DailyUsage = {
  day: string;
  proxiedDownloads: number;
  directRedirects: number;
  uploads: number;
  deletes: number;
  copies: number;
  multipartOps: number;
  bytesProxied: number;
  bytesDirectEstimated: number;
  /** 应用观测到的 Class B 事务（Worker 侧真实发起） */
  observedClassB: number;
  /** 观测 + 直传估算 */
  estimatedClassB: number;
  /** 逐小时序列 */
  hourly: { hour: number; observed: number; estimated: number }[];
};

/** 空增量。 */
export function emptyDelta(): Required<UsageDelta> {
  return {
    proxiedDownloads: 0,
    directRedirects: 0,
    uploads: 0,
    deletes: 0,
    copies: 0,
    multipartOps: 0,
    bytesProxied: 0,
    bytesDirectEstimated: 0,
  };
}

/** 合并两个增量。 */
export function mergeDelta(a: UsageDelta, b: UsageDelta): Required<UsageDelta> {
  const out = emptyDelta();
  const keys = Object.keys(out) as (keyof Required<UsageDelta>)[];
  for (const k of keys) out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  return out;
}

/**
 * 应用观测到的 Class B 事务数。
 *
 * 计入：下载（中转）、上传、删除。
 * 不计入：直传下载（浏览器侧发生，应用观测不到，只能估算）、
 * 复制与分片管理操作（它们的计量归属以 B2 账单为准，不在这里臆断）。
 */
export function observedClassB(usage: {
  proxiedDownloads: number;
  uploads: number;
  deletes: number;
}): number {
  return usage.proxiedDownloads + usage.uploads + usage.deletes;
}

/** 估算的 Class B 事务数 = 观测 + 直传估算。 */
export function estimatedClassB(usage: {
  proxiedDownloads: number;
  directRedirects: number;
  uploads: number;
  deletes: number;
}): number {
  return usage.proxiedDownloads + usage.directRedirects + usage.uploads + usage.deletes;
}

/** 把逐小时行汇总成一天。 */
export function summarizeUsage(day: string, rows: HourlyRow[]): DailyUsage {
  const total = emptyDelta();
  for (const r of rows) {
    total.proxiedDownloads += r.proxiedDownloads;
    total.directRedirects += r.directRedirects;
    total.uploads += r.uploads;
    total.deletes += r.deletes;
    total.copies += r.copies;
    total.multipartOps += r.multipartOps;
    total.bytesProxied += r.bytesProxied;
    total.bytesDirectEstimated += r.bytesDirectEstimated;
  }
  const hourly = [...rows]
    .sort((a, b) => a.hour - b.hour)
    .map((r) => ({
      hour: r.hour,
      observed: r.proxiedDownloads + r.uploads + r.deletes,
      estimated: r.proxiedDownloads + r.directRedirects + r.uploads + r.deletes,
    }));
  return {
    day,
    ...total,
    observedClassB: observedClassB(total),
    estimatedClassB: estimatedClassB(total),
    hourly,
  };
}

/** 官方计量录入值。 */
export type OfficialReading = {
  day: string;
  classB: number;
  bytesDownloaded?: number | null;
  source?: string | null;
  recordedBy?: string | null;
  recordedAt?: number | null;
};

/** 评估输入。 */
export type EvaluateInput = {
  usage: DailyUsage;
  thresholds?: Partial<ClassBThresholds>;
  /** 当前时刻（毫秒）。传入以便测试固定时间。 */
  now: number;
  /** 官方计量读数（若有，优先用它算配额占用） */
  official?: OfficialReading | null;
  /** 当日已过去的整小时数（用于算速率）；默认按 UTC 小时推算 */
  hoursElapsed?: number;
};

export type ClassBEvaluation = {
  level: UsageLevel;
  levelLabel: string;
  /** 判定所用的数字来源 */
  source: "official" | "app-estimate";
  /** 用于判定的 Class B 计数 */
  used: number;
  quota: number;
  ratio: number;
  remaining: number;
  /** 每小时平均速率（Class B 次/小时） */
  ratePerHour: number;
  /** 预计耗尽时间（毫秒时间戳）；无法估算时为 null */
  projectedExhaustionAt: number | null;
  /** 距离预计耗尽还有多少小时；无法估算时为 null */
  hoursToExhaustion: number | null;
  /** 命中了哪些阈值 */
  reasons: string[];
  /** 异常增长检测结果 */
  anomaly: HourlyAnomaly | null;
  /** 应用观测值与官方计量的偏差（仅在两者都有时给出） */
  drift: { official: number; estimated: number; delta: number } | null;
};

/** 异常增长检测结果。 */
export type HourlyAnomaly = {
  detected: boolean;
  hour: number;
  latestCount: number;
  baselineAverage: number;
  multiplier: number;
  threshold: number;
};

const HOUR_MS = 3600 * 1000;

/** 阈值合并：默认值 + 覆盖值（只接受合法数值）。 */
export function resolveThresholds(overrides?: Partial<ClassBThresholds>): ClassBThresholds {
  const t = { ...DEFAULT_THRESHOLDS, ...(overrides ?? {}) };
  // 防御：配额必须为正；比例必须落在 (0, 1]；小时与分钟必须为正。
  if (!Number.isFinite(t.dailyQuota) || t.dailyQuota <= 0) t.dailyQuota = DEFAULT_THRESHOLDS.dailyQuota;
  for (const k of ["warnRatio", "highRatio", "criticalRatio"] as const) {
    if (!Number.isFinite(t[k]) || t[k] <= 0 || t[k] > 1) t[k] = DEFAULT_THRESHOLDS[k];
  }
  if (t.warnRatio > t.highRatio) t.warnRatio = DEFAULT_THRESHOLDS.warnRatio;
  if (t.highRatio > t.criticalRatio) t.highRatio = DEFAULT_THRESHOLDS.criticalRatio;
  for (const k of [
    "exhaustionHorizonHours",
    "criticalHorizonHours",
    "anomalyBaselineHours",
    "alertCooldownMinutes",
  ] as const) {
    if (!Number.isFinite(t[k]) || t[k] <= 0) t[k] = DEFAULT_THRESHOLDS[k];
  }
  if (!Number.isFinite(t.anomalyMultiplier) || t.anomalyMultiplier <= 1) {
    t.anomalyMultiplier = DEFAULT_THRESHOLDS.anomalyMultiplier;
  }
  if (!Number.isFinite(t.anomalyMinAbsolute) || t.anomalyMinAbsolute < 0) {
    t.anomalyMinAbsolute = DEFAULT_THRESHOLDS.anomalyMinAbsolute;
  }
  return t;
}

/** 当日已过去的整小时数（UTC）。 */
export function hoursElapsedAt(now: number): number {
  const d = new Date(now);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

/**
 * 异常增长检测：最新一个小时的计数显著高于基线窗口的平均值。
 *
 * 基线取「此前 anomalyBaselineHours 个小时」的平均值（不足则用已有的）。
 * 绝对门槛用于避免低流量下的倍数噪声（3 个请求 vs 1 个请求不该报警）。
 */
export function detectHourlyAnomaly(
  hourly: { hour: number; estimated: number }[],
  thresholds?: Partial<ClassBThresholds>,
): HourlyAnomaly | null {
  const t = resolveThresholds(thresholds);
  if (!hourly.length) return null;
  const sorted = [...hourly].sort((a, b) => a.hour - b.hour);
  const latest = sorted[sorted.length - 1];
  const baselineRows = sorted.slice(Math.max(0, sorted.length - 1 - t.anomalyBaselineHours), sorted.length - 1);
  const baselineAverage =
    baselineRows.length > 0
      ? baselineRows.reduce((sum, r) => sum + r.estimated, 0) / baselineRows.length
      : 0;

  // 基线为 0 时用「绝对门槛」兜底：latest 超过门槛即视为异常
  const threshold = Math.max(baselineAverage * t.anomalyMultiplier, t.anomalyMinAbsolute);
  const detected = latest.estimated >= threshold && latest.estimated > 0;
  return {
    detected,
    hour: latest.hour,
    latestCount: latest.estimated,
    baselineAverage: Math.round(baselineAverage * 100) / 100,
    multiplier: t.anomalyMultiplier,
    threshold: Math.round(threshold * 100) / 100,
  };
}

/**
 * 预计耗尽时间。
 *
 * 速率 = 当日累计 / 已过去小时数。
 * 速率为 0（今天还没有任何事务）时无法估算，返回 null。
 */
export function projectExhaustion(
  used: number,
  quota: number,
  ratePerHour: number,
  now: number,
): { projectedExhaustionAt: number | null; hoursToExhaustion: number | null } {
  if (!Number.isFinite(ratePerHour) || ratePerHour <= 0) {
    return { projectedExhaustionAt: null, hoursToExhaustion: null };
  }
  const remaining = Math.max(0, quota - used);
  const hoursToExhaustion = Math.round((remaining / ratePerHour) * 100) / 100;
  return {
    projectedExhaustionAt: now + hoursToExhaustion * HOUR_MS,
    hoursToExhaustion,
  };
}

/**
 * 综合评估：给出四级状态、配额占用比例、预计耗尽时间与异常增长结论。
 *
 * 优先级（从高到低）：
 *   1. 已达 criticalRatio 或预计 2 小时内耗尽 → exhausted（预计耗尽）
 *   2. 已达 highRatio 或预计 24 小时内耗尽 → high（高风险）
 *   3. 已达 warnRatio → near（接近阈值）
 *   4. 否则 → normal（正常）
 */
export function evaluateClassB(input: EvaluateInput): ClassBEvaluation {
  const t = resolveThresholds(input.thresholds);
  const { usage, now } = input;

  const hasOfficial = Boolean(input.official && input.official.classB > 0);
  const source: ClassBEvaluation["source"] = hasOfficial ? "official" : "app-estimate";
  const used = hasOfficial ? (input.official as OfficialReading).classB : usage.estimatedClassB;

  const elapsed = Math.max(0.5, input.hoursElapsed ?? hoursElapsedAt(now));
  const ratePerHour = used / elapsed;
  const quota = t.dailyQuota;
  const remaining = Math.max(0, quota - used);
  const ratio = quota > 0 ? used / quota : 0;

  const { projectedExhaustionAt, hoursToExhaustion } = projectExhaustion(used, quota, ratePerHour, now);

  const reasons: string[] = [];
  let level: UsageLevel = "normal";

  if (ratio >= t.criticalRatio) {
    level = "exhausted";
    reasons.push(`当日 Class B 已达配额的 ${(ratio * 100).toFixed(1)}%（阈值 ${(t.criticalRatio * 100).toFixed(0)}%）`);
  } else if (hoursToExhaustion !== null && hoursToExhaustion <= t.criticalHorizonHours) {
    level = "exhausted";
    reasons.push(`按当前速率预计 ${hoursToExhaustion.toFixed(1)} 小时内耗尽当日配额`);
  } else if (ratio >= t.highRatio) {
    level = "high";
    reasons.push(`当日 Class B 已达配额的 ${(ratio * 100).toFixed(1)}%（阈值 ${(t.highRatio * 100).toFixed(0)}%）`);
  } else if (hoursToExhaustion !== null && hoursToExhaustion <= t.exhaustionHorizonHours) {
    level = "high";
    reasons.push(`按当前速率预计 ${hoursToExhaustion.toFixed(1)} 小时内耗尽当日配额`);
  } else if (ratio >= t.warnRatio) {
    level = "near";
    reasons.push(`当日 Class B 已达配额的 ${(ratio * 100).toFixed(1)}%（阈值 ${(t.warnRatio * 100).toFixed(0)}%）`);
  }

  const anomaly = detectHourlyAnomaly(usage.hourly, t);
  if (anomaly?.detected) {
    reasons.push(
      `第 ${anomaly.hour} 小时事务数 ${anomaly.latestCount} 显著高于基线 ${anomaly.baselineAverage}（阈值 ${anomaly.threshold}）`,
    );
  }

  const drift =
    hasOfficial && usage.estimatedClassB > 0
      ? {
          official: (input.official as OfficialReading).classB,
          estimated: usage.estimatedClassB,
          delta: (input.official as OfficialReading).classB - usage.estimatedClassB,
        }
      : null;

  return {
    level,
    levelLabel: LEVEL_LABELS[level],
    source,
    used,
    quota,
    ratio: Math.round(ratio * 10000) / 10000,
    remaining,
    ratePerHour: Math.round(ratePerHour * 100) / 100,
    projectedExhaustionAt,
    hoursToExhaustion,
    reasons,
    anomaly,
    drift,
  };
}

/** 告警状态（持久化到 D1）。 */
export type AlertState = {
  /** 告警键：同一天同一类告警只有一个状态 */
  key: string;
  level: UsageLevel;
  lastNotifiedAt: number;
  notifyCount: number;
  updatedAt: number;
};

export type AlertKind = "threshold" | "anomaly";

export type AlertDecision = {
  shouldNotify: boolean;
  /** 通知原因（用于日志与告警记录） */
  reason:
    | "first_observation"
    | "escalation"
    | "cooldown_elapsed"
    | "recovery"
    | "suppressed_duplicate"
    | "below_threshold";
  level: UsageLevel;
  nextState: AlertState;
};

/**
 * 告警去重决策。
 *
 * 规则（避免「一次异常请求刷出大量重复告警」）：
 * - 首次出现且状态非 normal → 通知（first_observation）
 * - 状态升级 → 通知（escalation）
 * - 同级且距上次通知已过冷却时间 → 通知（cooldown_elapsed）
 * - 同级且仍在冷却窗口内 → **不通知**（suppressed_duplicate）
 * - 状态从非 normal 回落到 normal → 通知一次恢复（recovery）
 * - 从未达到阈值 → 不通知（below_threshold）
 *
 * 告警键按「日期 + 类别」区分：阈值告警与异常增长告警互不抑制。
 */
export function decideAlert(
  prev: AlertState | null,
  level: UsageLevel,
  kind: AlertKind,
  now: number,
  thresholds?: Partial<ClassBThresholds>,
): AlertDecision {
  const t = resolveThresholds(thresholds);
  const key = `${kind}`;
  const prevLevel = prev?.level ?? "normal";
  const escalated = LEVEL_ORDER[level] > LEVEL_ORDER[prevLevel];
  const dropped = LEVEL_ORDER[level] < LEVEL_ORDER[prevLevel];

  const base: AlertState = {
    key,
    level,
    lastNotifiedAt: prev?.lastNotifiedAt ?? 0,
    notifyCount: prev?.notifyCount ?? 0,
    updatedAt: now,
  };

  if (level === "normal") {
    if (prev && prevLevel !== "normal") {
      return {
        shouldNotify: true,
        reason: "recovery",
        level,
        nextState: { ...base, lastNotifiedAt: now, notifyCount: prev.notifyCount + 1 },
      };
    }
    return {
      shouldNotify: false,
      reason: "below_threshold",
      level,
      nextState: { ...base, lastNotifiedAt: prev?.lastNotifiedAt ?? 0, notifyCount: prev?.notifyCount ?? 0 },
    };
  }

  if (!prev) {
    return {
      shouldNotify: true,
      reason: "first_observation",
      level,
      nextState: { ...base, lastNotifiedAt: now, notifyCount: 1 },
    };
  }

  if (escalated) {
    return {
      shouldNotify: true,
      reason: "escalation",
      level,
      nextState: { ...base, lastNotifiedAt: now, notifyCount: prev.notifyCount + 1 },
    };
  }

  if (dropped) {
    // 降级但不回到 normal：只更新状态，不再重复通知（避免抖动刷屏）
    return {
      shouldNotify: false,
      reason: "suppressed_duplicate",
      level,
      nextState: { ...base, lastNotifiedAt: prev.lastNotifiedAt, notifyCount: prev.notifyCount },
    };
  }

  const minutesSince = (now - prev.lastNotifiedAt) / 60000;
  if (minutesSince >= t.alertCooldownMinutes) {
    return {
      shouldNotify: true,
      reason: "cooldown_elapsed",
      level,
      nextState: { ...base, lastNotifiedAt: now, notifyCount: prev.notifyCount + 1 },
    };
  }

  return {
    shouldNotify: false,
    reason: "suppressed_duplicate",
    level,
    nextState: { ...base, lastNotifiedAt: prev.lastNotifiedAt, notifyCount: prev.notifyCount },
  };
}

/** 告警文案（写入告警记录 / 日志）。 */
export function formatAlertMessage(
  kind: AlertKind,
  level: UsageLevel,
  evaluation: ClassBEvaluation,
): string {
  const label = LEVEL_LABELS[level];
  if (kind === "anomaly") {
    const a = evaluation.anomaly;
    return a?.detected
      ? `[B2 用量异常] 第 ${a.hour} 小时事务数 ${a.latestCount}，超过基线 ${a.baselineAverage} 的 ${a.multiplier} 倍（阈值 ${a.threshold}）`
      : `[B2 用量异常] 第 ${a?.hour ?? "?"} 小时事务数 ${a?.latestCount ?? 0}，未超过阈值 ${a?.threshold ?? 0}`;
  }
  const ratioText = `${(evaluation.ratio * 100).toFixed(1)}%`;
  const sourceText =
    evaluation.source === "official" ? "官方计量" : "应用估算";
  return `[B2 Class B ${label}] 当日计数 ${evaluation.used}，占配额 ${ratioText}（${sourceText}）；${
    evaluation.hoursToExhaustion !== null
      ? `预计 ${evaluation.hoursToExhaustion.toFixed(1)} 小时后耗尽`
      : "暂无耗尽预估"
  }`;
}
