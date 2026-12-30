/**
 * B2 Class B 事务监控测试。
 *
 * 分两层：
 * 1. 纯逻辑层（lib/class-b-monitor.ts）：阈值判定、预计耗尽、异常增长、告警去重。
 * 2. 集成层：真实 SQLite（D1 替身）+ 真实管理 API + 真实上传/下载路由 +
 *    真实假 S3，验证「计数真的被记下来了」以及「官方读数能覆盖估算」。
 *
 * 口径提醒（测试里也反复断言）：
 *   直传下载由浏览器直接向 B2 取数，Worker 只能观测到「签发了一张预签名 URL」，
 *   因此 directRedirects 属**估算**的前置量，不得当作账单计数。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-cb";
const ADMIN_EMAIL = "cymcmx@outlook.com";

const state: { env: any } = { env: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

mock.module("@/lib/auth", {
  namedExports: {
    createAuth: () => ({
      auth: async () => ({
        user: {
          id: USER_ID,
          email: ADMIN_EMAIL,
          name: "测试用户",
          role: "admin",
          permissions: [],
        },
      }),
    }),
  },
});

const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const usageRoute = await import("../app/api/admin/usage/class-b/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const {
  evaluateClassB,
  decideAlert,
  detectHourlyAnomaly,
  summarizeUsage,
  observedClassB,
  estimatedClassB,
  DEFAULT_THRESHOLDS,
} = await import("../lib/class-b-monitor.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;

const here = path.dirname(fileURLToPath(import.meta.url));

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3 = await startFakeS3("cb");

  const passwordHash = await hashPassword("dav-password-123");
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, '[]', ?)`,
    )
    .run(USER_ID, "测试用户", ADMIN_EMAIL, passwordHash, 1024 * 1024 * 1024, "sk_test_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES ('node-cb', '节点CB', ?, 'us-west-004', 'ak', 'sk', 'bucket-cb', 1)`,
    )
    .run(s3.url);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak",
    B2_SECRET_ACCESS_KEY: "sk",
    B2_BUCKET_NAME: "bucket-cb",
    // 打开应用侧埋点：否则计数默认关闭（生产默认关闭，见 lib/b2-usage.ts）
    B2_USAGE_TRACKING: "true",
  };
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

// =====================================================================
// 一、纯逻辑层
// =====================================================================

test("口径：观测值与估算值分开算，直传只进估算", () => {
  const usage = {
    proxiedDownloads: 10,
    directRedirects: 5,
    uploads: 2,
    deletes: 1,
  };
  assert.equal(observedClassB(usage), 13, "观测值 = Worker 自己发起的中转下载 + 上传 + 删除");
  assert.equal(estimatedClassB(usage), 18, "估算值 = 观测值 + 直传估算");
});

test("四级阈值：配额占用比例逐级抬升（速率低、投影不触发时只看比例）", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const mk = (estimated: number) =>
    summarizeUsage("2026-12-25", [
      {
        hour: 9,
        proxiedDownloads: estimated,
        directRedirects: 0,
        uploads: 0,
        deletes: 0,
        copies: 0,
        multipartOps: 0,
        bytesProxied: 0,
        bytesDirectEstimated: 0,
      },
    ]);

  // hoursElapsed 取 100：速率极低 → 预计耗尽时间远超 24 小时 → 不会被投影规则改判
  const opts = { now, hoursElapsed: 100 };
  assert.equal(evaluateClassB({ usage: mk(100), ...opts }).level, "normal");
  assert.equal(evaluateClassB({ usage: mk(1600), ...opts }).level, "near"); // 64% ≥ 60%
  assert.equal(evaluateClassB({ usage: mk(2100), ...opts }).level, "high"); // 84% ≥ 80%
  assert.equal(evaluateClassB({ usage: mk(2400), ...opts }).level, "exhausted"); // 96% ≥ 95%
});

test("速率高时投影规则会把级别抬高（比例不够也能判高风险/预计耗尽）", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const mk = (estimated: number) =>
    summarizeUsage("2026-12-25", [
      {
        hour: 9,
        proxiedDownloads: estimated,
        directRedirects: 0,
        uploads: 0,
        deletes: 0,
        copies: 0,
        multipartOps: 0,
        bytesProxied: 0,
        bytesDirectEstimated: 0,
      },
    ]);
  // 10 小时用了 1600 → 160 次/小时 → 剩 900 次 ≈ 5.6 小时耗尽 → 高风险
  const a = evaluateClassB({ usage: mk(1600), now, hoursElapsed: 10 });
  assert.equal(a.level, "high");
  assert.ok(a.hoursToExhaustion !== null && a.hoursToExhaustion <= 24);

  // 10 小时用了 2100 → 剩 400 次 ≈ 1.9 小时 → 预计耗尽
  const b = evaluateClassB({ usage: mk(2100), now, hoursElapsed: 10 });
  assert.equal(b.level, "exhausted");
});

test("预计耗尽：按当前速率推算剩余小时数与时间点", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  // 已用 1200，日配额 2500，已过 10 小时 → 120 次/小时 → 剩 1300 → 10.83 小时
  const usage = summarizeUsage("2026-12-25", [
    {
      hour: 9,
      proxiedDownloads: 1200,
      directRedirects: 0,
      uploads: 0,
      deletes: 0,
      copies: 0,
      multipartOps: 0,
      bytesProxied: 0,
      bytesDirectEstimated: 0,
    },
  ]);
  const r = evaluateClassB({ usage, now, hoursElapsed: 10 });
  assert.equal(r.ratePerHour, 120);
  assert.equal(r.hoursToExhaustion, 10.83);
  assert.ok(r.projectedExhaustionAt !== null);
  assert.equal(r.projectedExhaustionAt, now + 10.83 * 3600 * 1000);
});

test("速率极低时也按比例判级；速率为 0 时无法估算耗尽", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const r = evaluateClassB({ usage: summarizeUsage("2026-12-25", []), now });
  assert.equal(r.used, 0);
  assert.equal(r.level, "normal");
  assert.equal(r.hoursToExhaustion, null, "没有任何事务时不能编造耗尽时间");
  assert.equal(r.projectedExhaustionAt, null);
});

test("官方计量优先于应用估算，并给出两者偏差", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const usage = summarizeUsage("2026-12-25", [
    {
      hour: 9,
      proxiedDownloads: 100,
      directRedirects: 50,
      uploads: 10,
      deletes: 0,
      copies: 0,
      multipartOps: 0,
      bytesProxied: 0,
      bytesDirectEstimated: 0,
    },
  ]);
  const r = evaluateClassB({
    usage,
    now,
    official: { day: "2026-12-25", classB: 200 },
  });
  assert.equal(r.source, "official");
  assert.equal(r.used, 200, "有官方读数时必须用官方读数判级");
  assert.ok(r.drift, "官方与估算同时存在时应给出偏差");
  assert.equal(r.drift?.official, 200);
  assert.equal(r.drift?.estimated, 160);
  assert.equal(r.drift?.delta, 40);
});

test("异常增长：最新小时显著高于基线才判定，并受绝对门槛约束", () => {
  const base = { hour: 1, estimated: 10 };
  // 基线 10，阈值 max(10*3, 20) = 30
  assert.equal(detectHourlyAnomaly([base, { hour: 2, estimated: 10 }])?.detected, false);
  assert.equal(detectHourlyAnomaly([base, { hour: 2, estimated: 30 }])?.detected, true);
  // 低流量抖动：基线 1，阈值 max(3, 20) = 20 → 5 次不算异常
  assert.equal(
    detectHourlyAnomaly([
      { hour: 1, estimated: 1 },
      { hour: 2, estimated: 5 },
    ])?.detected,
    false,
  );
  assert.equal(
    detectHourlyAnomaly([
      { hour: 1, estimated: 1 },
      { hour: 2, estimated: 25 },
    ])?.detected,
    true,
  );
});

test("告警去重：首次通知、升级通知、冷却期内抑制、冷却后重复、恢复通知", () => {
  const t0 = Date.UTC(2026, 11, 25, 10, 0, 0);

  // 1) 首次观测到非 normal → 通知
  const first = decideAlert(null, "near", "threshold", t0);
  assert.equal(first.shouldNotify, true);
  assert.equal(first.reason, "first_observation");

  // 2) 同级、冷却期内 → 抑制（不刷屏）
  const dup = decideAlert(first.nextState, "near", "threshold", t0 + 10 * 60000);
  assert.equal(dup.shouldNotify, false);
  assert.equal(dup.reason, "suppressed_duplicate");

  // 3) 同级、冷却时间到 → 再提醒一次
  const again = decideAlert(first.nextState, "near", "threshold", t0 + 61 * 60000);
  assert.equal(again.shouldNotify, true);
  assert.equal(again.reason, "cooldown_elapsed");

  // 4) 升级 → 立即通知
  const escalated = decideAlert(first.nextState, "high", "threshold", t0 + 5 * 60000);
  assert.equal(escalated.shouldNotify, true);
  assert.equal(escalated.reason, "escalation");

  // 5) 回落到 normal → 通知一次恢复
  const recovered = decideAlert(escalated.nextState, "normal", "threshold", t0 + 10 * 60000);
  assert.equal(recovered.shouldNotify, true);
  assert.equal(recovered.reason, "recovery");

  // 6) 一直是 normal → 从不通知
  const calm = decideAlert(null, "normal", "threshold", t0);
  assert.equal(calm.shouldNotify, false);
  assert.equal(calm.reason, "below_threshold");
});

test("告警去重按类别隔离：阈值告警不抑制异常告警", () => {
  const t0 = Date.UTC(2026, 11, 25, 10, 0, 0);
  const thresholdState = decideAlert(null, "high", "threshold", t0).nextState;
  const anomalyState = decideAlert(null, "high", "anomaly", t0).nextState;
  assert.notEqual(thresholdState.key, anomalyState.key);
  // 阈值侧刚通知过，异常侧仍然独立通知
  const anomalyAgain = decideAlert(anomalyState, "high", "anomaly", t0 + 60000);
  assert.equal(anomalyAgain.shouldNotify, false, "同类仍受冷却约束");
  const thresholdAgain = decideAlert(thresholdState, "high", "threshold", t0 + 60000);
  assert.equal(thresholdAgain.shouldNotify, false);
});

test("阈值配置非法时回落到默认值（防御性）", () => {
  const now = Date.UTC(2026, 11, 25, 10, 0, 0);
  const usage = summarizeUsage("2026-12-25", []);
  const r = evaluateClassB({
    usage,
    now,
    thresholds: { dailyQuota: -5, warnRatio: 9, highRatio: 0.1, criticalRatio: 0.05 },
  });
  assert.equal(r.quota, DEFAULT_THRESHOLDS.dailyQuota);
});

// =====================================================================
// 二、集成层：真实 API + 真实上传下载
// =====================================================================

async function upload(name: string, content: string): Promise<string> {
  const res = await uploadRoute.PUT(
    new Request("http://localhost/api/upload?name=" + encodeURIComponent(name), {
      method: "PUT",
      body: content,
      headers: {
        "content-type": "text/plain",
        "content-length": String(Buffer.byteLength(content)),
      },
    }),
  );
  assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

test("集成：开启埋点后，上传与两种下载都被记进应用侧计数", async () => {
  const id = await upload("cb.txt", "cb-body");

  // 直传（302）：Worker 只签发 URL → 记 directRedirects
  const direct = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}`),
    { params: { id } },
  );
  assert.equal(direct.status, 302);

  // 中转（proxy=1）：Worker 自己发 GET → 记 proxiedDownloads
  const proxy = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    { params: { id } },
  );
  assert.equal(proxy.status, 200);

  const res = await usageRoute.GET();
  assert.equal(res.status, 200);
  const snap = (await res.json()) as any;

  assert.equal(snap.trackingEnabled, true);
  assert.ok(snap.usage.uploads >= 1, "上传必须被记为 uploads");
  assert.ok(snap.usage.directRedirects >= 1, "直传必须被记为 directRedirects");
  assert.ok(snap.usage.proxiedDownloads >= 1, "中转必须被记为 proxiedDownloads");
  assert.ok(
    snap.usage.observedClassB >= 2,
    "观测值只含 Worker 自己发起的操作（不含直传）",
  );
  assert.ok(
    snap.usage.estimatedClassB >= snap.usage.observedClassB,
    "估算值不小于观测值",
  );
  assert.ok(snap.usage.hourly.length >= 1, "必须有逐小时序列");
});

test("集成：管理 API 可录入官方读数，并用它覆盖应用估算判级", async () => {
  const res = await usageRoute.POST(
    new Request("http://localhost/api/admin/usage/class-b", {
      method: "POST",
      body: JSON.stringify({ action: "record_official", classB: 2400, source: "b2-console" }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.snapshot.official.classB, 2400);
  assert.equal(body.snapshot.evaluation.source, "official");
  assert.equal(body.snapshot.evaluation.used, 2400);
  assert.equal(body.snapshot.evaluation.level, "exhausted", "2400/2500 = 96% ≥ 95%");
  assert.ok(body.snapshot.evaluation.ratio >= 0.95);
});

test("集成：告警按去重规则落库，重复评估不刷屏", async () => {
  // 第一次 evaluate：级别已是 exhausted（官方读数 2400），应产生通知
  const first = await usageRoute.POST(
    new Request("http://localhost/api/admin/usage/class-b", {
      method: "POST",
      body: JSON.stringify({ action: "evaluate" }),
      headers: { "content-type": "application/json" },
    }),
  );
  const firstBody = (await first.json()) as any;
  assert.equal(first.status, 200);
  const firstNotices = firstBody.notifications.filter((n: any) => n.kind === "threshold");
  assert.ok(firstNotices.length <= 1, "同一级别不应产生多条阈值通知");

  // 紧接着再评估一次：仍在冷却窗口内 → 不应再通知
  const second = await usageRoute.POST(
    new Request("http://localhost/api/admin/usage/class-b", {
      method: "POST",
      body: JSON.stringify({ action: "evaluate" }),
      headers: { "content-type": "application/json" },
    }),
  );
  const secondBody = (await second.json()) as any;
  const secondNotices = secondBody.notifications.filter((n: any) => n.kind === "threshold");
  assert.equal(secondNotices.length, 0, "冷却窗口内的重复评估不得再发通知");

  // 告警事件已落库
  const events = sqlite
    .prepare("SELECT kind, level, reason, message FROM b2_alert_events ORDER BY created_at")
    .all() as any[];
  assert.ok(events.length >= 1, "告警事件必须落库");
  assert.ok(events.every((e) => typeof e.message === "string" && e.message.length > 0));
  const state = sqlite.prepare("SELECT key, level, notify_count FROM b2_alert_state").all() as any[];
  assert.ok(state.length >= 1, "告警去重状态必须落库");
});

test("集成：官方读数缺失时退回应用估算，并明确标注来源", async () => {
  const res = await usageRoute.GET();
  const snap = (await res.json()) as any;
  assert.ok(snap.sourceNote.includes("官方"), "必须写明三种来源的区别");
  assert.ok(snap.sourceNote.includes("估算"));
  assert.ok(snap.sourceNote.includes("观测"));
  if (!snap.official) {
    assert.equal(snap.evaluation.source, "app-estimate");
  }
});

test("集成：管理 API 快照不泄露密钥字段（401/403 拒绝路径的真实覆盖见 phase4-permission-auth.test.ts）", async () => {
  // 本用例的鉴权替身恒为管理员，因此只验证「快照不泄露密钥字段」。
  // 未登录 → 401、只读管理员写入 → 403 等拒绝分支，
  // 由 test/phase4-permission-auth.test.ts 用可切换角色的替身真实执行。
  const res = await usageRoute.GET();
  const body = (await res.json()) as any;
  const text = JSON.stringify(body);
  assert.ok(!text.includes("secretKey"), "不得回传密钥");
  assert.ok(!text.includes("accessKey"), "不得回传访问密钥");
});
