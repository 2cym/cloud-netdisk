/**
 * Phase 10-A（B2 Class B 监控）的口径与降级护栏。
 *
 * ## 背景
 *
 * `research/phase10-a-b2-static-analysis.md` 是对 Class B 监控的**只读静态审查**，
 * 结论是：三级数据来源（official / app-observed / app-estimate）严格分离、
 * 零真实 B2 消耗、鉴权已修复。
 *
 * 但那份报告是**静态**的 —— 它没有回答几个只有运行代码才能回答的问题：
 *
 * - 官方读数是坏数据（0 / 负数 / NaN）时，会不会把判级带偏？
 * - 观测值与估算值在**返回值**里是否真的分得开？
 * - 阈值真的能被环境变量覆盖吗（报告里说可以，但没验证过）？
 * - 代码里会不会残留「Class B 每天 2,500 次上限」这种**已被官方口径推翻**的说法？
 *
 * 本文件补上这些运行时断言。**全程纯函数调用 + 内存数据**，
 * 不访问真实 B2、不消耗任何真实额度、不写生产库。
 *
 * ## 护栏清单
 *
 *   P-1 官方读数为 0 → 降级到应用估算，source 标为 app-estimate
 *   P-2 官方读数为负数（数据损坏）→ 降级，坏数据不得参与判级
 *   P-3 官方读数为 NaN（数据损坏）→ 降级，不得产生 NaN 判级
 *   P-4 官方读数有效时 → source 为 official，且 drift 给出官方与估算的偏差
 *   P-5 观测值与估算值在返回值中必须分离且可区分
 *   P-6 直传计数只进估算，绝不进观测
 *   P-7 阈值可被环境变量覆盖；非法值回落到默认值
 *   P-8 代码中不得残留「Class B 每天 2,500 次上限」的旧计费说法
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  evaluateClassB,
  observedClassB,
  estimatedClassB,
  summarizeUsage,
  DEFAULT_THRESHOLDS,
  type HourlyRow,
  type DailyUsage,
} from "../lib/class-b-monitor.ts";
import { thresholdsFromEnv } from "../lib/b2-usage.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");

/** 构造一份最小可用的逐小时用量行 */
function hourly(
  overrides: Partial<{
    proxiedDownloads: number;
    uploads: number;
    deletes: number;
    directRedirects: number;
    copies: number;
    multipartOps: number;
    bytesProxied: number;
    bytesDirectEstimated: number;
  }> = {},
): HourlyRow {
  return {
    hour: 0,
    proxiedDownloads: overrides.proxiedDownloads ?? 0,
    uploads: overrides.uploads ?? 0,
    deletes: overrides.deletes ?? 0,
    directRedirects: overrides.directRedirects ?? 0,
    copies: overrides.copies ?? 0,
    multipartOps: overrides.multipartOps ?? 0,
    bytesProxied: overrides.bytesProxied ?? 0,
    bytesDirectEstimated: overrides.bytesDirectEstimated ?? 0,
  };
}

function usageOf(rows: HourlyRow[]): DailyUsage {
  return summarizeUsage("2026-12-29", rows);
}

/** 一个「正常」的应用侧用量：观测 100 次 */
const BASE_ROWS = [hourly({ proxiedDownloads: 100, uploads: 5, deletes: 1 })];

// ---------------------------------------------------------------------------
// P-1 / P-2 / P-3 官方读数为坏数据时必须降级
// ---------------------------------------------------------------------------

test("P-1 官方读数为 0：降级到应用估算，source 标为 app-estimate", () => {
  const usage = usageOf(BASE_ROWS);
  const r = evaluateClassB({
    usage,
    now: Date.parse("2026-12-29T12:00:00Z"),
    hoursElapsed: 12,
    official: { day: "2026-12-29", classB: 0 },
  });
  assert.equal(r.source, "app-estimate", "官方读数为 0 时必须降级到应用估算");
  assert.equal(r.drift, null, "没有有效官方读数时不得给出偏差");
});

test("P-2 官方读数为负数（数据损坏）：降级，坏数据不得参与判级", () => {
  const usage = usageOf(BASE_ROWS);
  const r = evaluateClassB({
    usage,
    now: Date.parse("2026-12-29T12:00:00Z"),
    hoursElapsed: 12,
    official: { day: "2026-12-29", classB: -999 },
  });
  assert.equal(r.source, "app-estimate", "负数官方读数必须被拒绝并降级");
  assert.ok(
    Number.isFinite(r.used) && r.used >= 0,
    `used 必须是有限非负数，实际：${r.used}`,
  );
});

test("P-3 官方读数为 NaN（数据损坏）：降级，不得产生 NaN 判级", () => {
  const usage = usageOf(BASE_ROWS);
  const r = evaluateClassB({
    usage,
    now: Date.parse("2026-12-29T12:00:00Z"),
    hoursElapsed: 12,
    official: { day: "2026-12-29", classB: Number.NaN },
  });
  assert.equal(r.source, "app-estimate", "NaN 官方读数必须被拒绝并降级");
  assert.ok(
    Number.isFinite(r.used) && Number.isFinite(r.ratio),
    `used/ratio 必须是有限数，实际：used=${r.used} ratio=${r.ratio}`,
  );
  assert.ok(
    ["normal", "near", "high", "exhausted"].includes(r.level),
    `level 必须是合法档位，实际：${r.level}`,
  );
});

// ---------------------------------------------------------------------------
// P-4 有效官方读数优先，并给出偏差
// ---------------------------------------------------------------------------

test("P-4 官方读数有效时 source=official，且 drift 给出官方与估算的偏差", () => {
  const usage = usageOf(BASE_ROWS); // 观测 100 + 5 + 1 = 106，估算同为 106
  const r = evaluateClassB({
    usage,
    now: Date.parse("2026-12-29T12:00:00Z"),
    hoursElapsed: 12,
    official: { day: "2026-12-29", classB: 250 },
  });
  assert.equal(r.source, "official", "有效官方读数必须优先");
  assert.equal(r.used, 250, "used 必须取官方读数");
  assert.ok(r.drift, "有官方读数时必须给出 drift");
  assert.equal(r.drift.official, 250);
  assert.equal(r.drift.estimated, usage.estimatedClassB);
  assert.equal(
    r.drift.delta,
    250 - usage.estimatedClassB,
    "delta 必须是官方减估算",
  );
});

// ---------------------------------------------------------------------------
// P-5 / P-6 观测与估算必须分离
// ---------------------------------------------------------------------------

test("P-5 观测值与估算值在返回值中必须分离且可区分", () => {
  const usage = usageOf([
    hourly({ proxiedDownloads: 10, uploads: 2, deletes: 1, directRedirects: 7 }),
  ]);
  assert.equal(usage.observedClassB, 13, "观测 = 中转下载 + 上传 + 删除");
  assert.equal(usage.estimatedClassB, 20, "估算 = 观测 + 直传");
  assert.notEqual(
    usage.observedClassB,
    usage.estimatedClassB,
    "直传必须让观测与估算产生差异（否则说明直传被混进了观测）",
  );
});

test("P-6 直传计数绝不入观测值", () => {
  const rows = [hourly({ proxiedDownloads: 0, uploads: 0, deletes: 0, directRedirects: 999 })];
  const usage = usageOf(rows);
  assert.equal(usage.observedClassB, 0, "纯直传时观测值必须是 0");
  assert.equal(usage.estimatedClassB, 999, "纯直传时估算值应等于直传数");

  // 类型层面也证明了这一点：observedClassB 的入参类型里**根本没有**
  // directRedirects 字段 —— 想把直传算进观测，连编译都过不了。
  assert.equal(
    observedClassB({ proxiedDownloads: 0, uploads: 0, deletes: 0 }),
    0,
    "observedClassB 只认中转下载/上传/删除三项",
  );
  assert.equal(
    estimatedClassB({
      proxiedDownloads: 0,
      uploads: 0,
      deletes: 0,
      directRedirects: 999,
    }),
    999,
    "estimatedClassB 才把直传计入",
  );
});

// ---------------------------------------------------------------------------
// P-7 阈值可被环境变量覆盖；非法值回落
// ---------------------------------------------------------------------------

test("P-7 阈值可被环境变量覆盖；非法值回落到默认值", () => {
  const overridden = thresholdsFromEnv({
    B2_CLASS_B_DAILY_QUOTA: "10000",
    B2_CLASS_B_WARN_RATIO: "0.5",
  });
  assert.equal(overridden.dailyQuota, 10000, "dailyQuota 必须可被环境变量覆盖");
  assert.equal(overridden.warnRatio, 0.5, "warnRatio 必须可被环境变量覆盖");
  // 未覆盖的项保持默认
  assert.equal(overridden.highRatio, DEFAULT_THRESHOLDS.highRatio);

  // 非法值必须回落默认值，而不是把非法值带进判级
  const bad = thresholdsFromEnv({
    B2_CLASS_B_DAILY_QUOTA: "not-a-number",
    B2_CLASS_B_WARN_RATIO: "5", // 比例 > 1，非法
  });
  assert.equal(
    bad.dailyQuota,
    DEFAULT_THRESHOLDS.dailyQuota,
    "非法 dailyQuota 必须回落到默认值",
  );
  assert.equal(
    bad.warnRatio,
    DEFAULT_THRESHOLDS.warnRatio,
    "非法 warnRatio 必须回落到默认值",
  );
  assert.ok(
    bad.warnRatio > 0 && bad.warnRatio < 1,
    "回落后的比例必须在 (0,1) 内",
  );
});

// ---------------------------------------------------------------------------
// P-8 代码中不得残留已被官方口径推翻的说法
// ---------------------------------------------------------------------------

test("P-8 代码中不得残留「Class B 每天 2,500 次上限」的旧计费说法", () => {
  // 这些是**运行时代码**（会被维护者读到的说明性注释）。
  // 研究目录下的历史报告保留原样 —— 它们是历史证据，不是活跃说明。
  const runtimeFiles = [
    "lib/class-b-monitor.ts",
    "lib/b2-usage.ts",
    "lib/download-response.ts",
    "app/api/admin/usage/class-b/route.ts",
  ];
  for (const rel of runtimeFiles) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    // 注释里若提到 2,500 / 2500，必须同时出现「免费」或「Class D」等限定语，
    // 避免再次把 Class D 的额度说成 Class B 的硬上限。
    const lines = src.split("\n");
    for (const line of lines) {
      if (!/2,?500/.test(line)) continue;
      const isComment = /^\s*(\*|\/\/|\/\*)/.test(line);
      if (!isComment) continue;
      // 限定语必须是**明确的归属澄清**，而不是随手一个「免费」——
      // 旧说法「免费档每天只有 2,500 次」本身含「免费」二字，
      // 若把它当限定词，这道护栏就永远抓不到真正的旧表述。
      const qualified =
        /Class D|不是\s*Class B|并非\s*Class B|Class B\s*免费|告警阈值|告警线|旧计费模型|不与.*账单.*绑定/.test(
          line,
        );
      assert.ok(
        qualified,
        `${rel} 的注释里出现「2,500」但没有限定其归属：${line.trim()}`,
      );
    }
  }
});
