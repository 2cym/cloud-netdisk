#!/usr/bin/env node
/**
 * 下载性能对比测量脚本（真实 B2，只读）。
 *
 * 对比两条交付路径：
 *   A) 中转（优化前语义）：Worker 从 B2 拉完整对象再回吐给客户端
 *   B) 直传（优化后语义）：客户端用预签名 URL 直接从 B2 拉
 *
 * 每组重复多次，输出：均速 / 最低速 / 耗时 / 首字节时间 / 失败率 / 完整性校验。
 *
 * 安全性：
 * - 只做 GET，不写、不删生产数据；
 * - 不打印任何 B2 key / secret / 签名参数（只打印脱敏后的 host 与指标）。
 *
 * 注意：B2 的 Class B 下载配额有上限，跑满一轮会消耗相当可观的下载流量，
 * 配额触顶后会返回 403 AccessDenied（download bandwidth / transaction cap exceeded）。
 * 配额按 UTC 日重置。
 *
 * 用法：
 *   # 需要能直连 B2（若本机设了失效代理，先清掉）
 *   $env:HTTP_PROXY=$null; $env:HTTPS_PROXY=$null
 *   $env:NODE_OPTIONS='--dns-result-order=ipv4first'
 *   node scripts/bench-download.mjs
 *
 *   # 每组重复次数（默认 5）
 *   $env:BENCH_REPEATS=10; node scripts/bench-download.mjs
 */
import { AwsClient } from "aws4fetch";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

// ---- 从 .env 读取凭据（仅本机内存使用，不落盘、不打印） ----
function loadEnv(path) {
  const out = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}

const env = loadEnv(new URL("../.env", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const ENDPOINT = env.B2_ENDPOINT;
const REGION = env.B2_REGION;
const BUCKET = env.B2_BUCKET_NAME;

const aws = new AwsClient({
  accessKeyId: env.B2_ACCESS_KEY_ID,
  secretAccessKey: env.B2_SECRET_ACCESS_KEY,
  region: REGION,
  service: "s3",
});

/** 目标文件：来自生产库的实际对象（只读引用） */
const TARGETS = [
  { label: "小文件 (~6KB)", key: "users/9f8d2046-2dc9-4dfb-95e0-3099597e72a6/af675d37-989b-4a41-a33c-2b30eb4ac54e/workbuddy-accounts-2026-12-01.json" },
  { label: "小文件 (~2.6KB)", key: "users/9f8d2046-2dc9-4dfb-95e0-3099597e72a6/ac97a5eb-5aba-43f3-9a90-c4c44f04560d/trae-accounts-2026-12-01.json" },
  { label: "中等文件 (~111KB)", key: "users/9f8d2046-2dc9-4dfb-95e0-3099597e72a6/66799762-8bd5-403f-acdf-41c0d18b1373/GameScaling__.docx" },
  { label: "大文件 (~16MB)", key: "users/37eb2398-923b-4487-9909-a1cd39e16949/7158da76-55a3-4b0c-ba9d-7c494fb8ce17/_.rar" },
  { label: "超大文件 (~70MB)", big: true, key: "users/9f8d2046-2dc9-4dfb-95e0-3099597e72a6/09fdb619-ac7d-42d6-b459-e20fb3fd9c1b/PingFangUI.tahoe.26.4.1.wght.wdth.ttc" },
];

const REPEATS = Number(process.env.BENCH_REPEATS || 5);
/**
 * 分段 / 续传这两组会成倍放大流量（4 段并发 ≈ 4 倍文件大小），
 * B2 每天有下载配额，跑满一轮就再也测不了。
 * 设 BENCH_MAX_BIG=1 可跳过超大文件，控制流量。
 */
const SKIP_BIG = process.env.BENCH_MAX_BIG === "1";
const RANGED_TARGETS = TARGETS.filter((t) => !(SKIP_BIG && t.big));
const RESUME_TARGETS = TARGETS.filter((t) => !(SKIP_BIG && t.big));

function fmtBytes(n) {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 测一次「中转」：模拟 Worker 从 B2 拉流并回吐给客户端。
 * 这是优化前的数据路径：Worker 出站拉取 → Worker 回吐。
 */
async function benchProxy(key) {
  const url = `${ENDPOINT}/${BUCKET}/${key}`;
  const t0 = performance.now();
  const res = await aws.fetch(url, { method: "GET" });
  const ttfb = performance.now() - t0;
  if (!res.ok) throw new Error(`upstream ${res.status}`);

  const hash = createHash("sha256");
  let bytes = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    hash.update(value);
  }
  const total = performance.now() - t0;
  return { bytes, ttfb, total, digest: hash.digest("hex") };
}

/**
 * 测一次「直传」：客户端拿预签名 URL 直接从 B2 拉。
 * 这是优化后的数据路径：Worker 只签发 URL，数据不经过 Worker。
 */
async function benchDirect(key) {
  const target = new URL(`${ENDPOINT}/${BUCKET}/${key}`);
  target.searchParams.set("X-Amz-Expires", "600");
  const signed = await aws.sign(
    { toString: () => target.toString() },
    { method: "GET", aws: { signQuery: true, service: "s3" } },
  );
  const directUrl = signed.url;

  const t0 = performance.now();
  const res = await fetch(directUrl);
  const ttfb = performance.now() - t0;
  if (!res.ok) throw new Error(`direct ${res.status}`);

  const hash = createHash("sha256");
  let bytes = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    hash.update(value);
  }
  const total = performance.now() - t0;
  return { bytes, ttfb, total, digest: hash.digest("hex") };
}

/** 分段下载：把对象切成 n 段并发 Range 请求，校验拼接结果 */
async function benchRanged(key, mode, parts) {
  const head = await aws.fetch(`${ENDPOINT}/${BUCKET}/${key}`, { method: "HEAD" });
  const totalSize = Number(head.headers.get("content-length"));
  const size = Math.ceil(totalSize / parts);
  const ranges = [];
  for (let i = 0; i < parts; i++) {
    const start = i * size;
    const end = Math.min(start + size - 1, totalSize - 1);
    if (start > end) break;
    ranges.push([start, end]);
  }

  const t0 = performance.now();
  const hash = createHash("sha256");
  let got = 0;
  const statuses = [];
  // 按**分段下标**归位后再按顺序求摘要：
  // 并发分段的完成顺序不确定，若按完成顺序拼接，摘要每次都不一样，无法用于校验。
  const bufs = [];
  await Promise.all(
    ranges.map(async ([start, end], i) => {
      // 中转路径：Worker 用签名请求 B2 的指定分段（Range 参与签名）
      // 直传路径：客户端用预签名 URL 直接分段拉取
      let res;
      if (mode === "direct") {
        const u = new URL(`${ENDPOINT}/${BUCKET}/${key}`);
        u.searchParams.set("X-Amz-Expires", "600");
        const s = await aws.sign(
          { toString: () => u.toString() },
          { method: "GET", aws: { signQuery: true, service: "s3" } },
        );
        res = await fetch(s.url, { headers: { Range: `bytes=${start}-${end}` } });
      } else {
        // 中转路径：与生产代码一致——Range 参与签名，
        // 让 Range 与签名严格绑定，上游行为确定可验证。
        res = await aws.fetch(`${ENDPOINT}/${BUCKET}/${key}`, {
          method: "GET",
          headers: { Range: `bytes=${start}-${end}` },
          aws: { allHeaders: true },
        });
      }
      statuses.push(res.status);
      if (res.status !== 206 && res.status !== 200) {
        throw new Error(`range ${res.status}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      bufs[i] = buf;
      got += buf.length;
    }),
  );
  for (const buf of bufs) hash.update(buf);
  const total = performance.now() - t0;
  return {
    bytes: got,
    expected: totalSize,
    elapsed: total,
    digest: hash.digest("hex"),
    ranges: ranges.length,
    statuses: statuses.slice().sort(),
  };
}

/** 断点续传：先取前 k 字节丢弃，再从 k 继续取完，校验最终内容 */
async function benchResume(key, mode, cutBytes) {
  const head = await aws.fetch(`${ENDPOINT}/${BUCKET}/${key}`, { method: "HEAD" });
  const totalSize = Number(head.headers.get("content-length"));

  const t0 = performance.now();
  const hash = createHash("sha256");
  let got = 0;

  // 第一段：取前 cutBytes 字节（模拟已下载部分，计入但模拟丢弃）
  const r1 = await fetchWithRange(key, mode, `bytes=0-${cutBytes - 1}`);
  got += r1.bytes;
  hash.update(r1.buf);

  // 第二段：从 cutBytes 续传到结尾
  const r2 = await fetchWithRange(key, mode, `bytes=${cutBytes}-${totalSize - 1}`);
  got += r2.bytes;
  hash.update(r2.buf);

  const elapsed = performance.now() - t0;
  return {
    bytes: got,
    expected: totalSize,
    elapsed,
    digest: hash.digest("hex"),
    statuses: [r1.status, r2.status],
  };
}

async function fetchWithRange(key, mode, range) {
  let res;
  if (mode === "direct") {
    const u = new URL(`${ENDPOINT}/${BUCKET}/${key}`);
    u.searchParams.set("X-Amz-Expires", "600");
    const s = await aws.sign(
      { toString: () => u.toString() },
      { method: "GET", aws: { signQuery: true, service: "s3" } },
    );
    res = await fetch(s.url, { headers: { Range: range } });
  } else {
    // 中转路径：Range 参与签名（与生产代码一致）
    res = await aws.fetch(`${ENDPOINT}/${BUCKET}/${key}`, {
      method: "GET",
      headers: { Range: range },
      aws: { allHeaders: true },
    });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  return { bytes: buf.length, buf, status: res.status };
}

function summarize(label, samples) {
  const ok = samples.filter((s) => !s.error);
  const speeds = ok.map((s) => (s.bytes / 1024 / 1024) / (s.total / 1000));
  const ttfbs = ok.map((s) => s.ttfb);
  const totals = ok.map((s) => s.total);
  const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  return {
    label,
    runs: samples.length,
    failures: samples.length - ok.length,
    avgMBps: avg(speeds).toFixed(2),
    minMBps: speeds.length ? Math.min(...speeds).toFixed(2) : "n/a",
    avgTTFB: avg(ttfbs).toFixed(1),
    avgTotal: avg(totals).toFixed(1),
    bytes: ok[0]?.bytes ?? 0,
    digests: new Set(ok.map((s) => s.digest)).size,
  };
}

const results = [];
/** 每次测量的原始样本（要求：记录原始结果，不只挑最快的一次） */
const raw = [];

for (const t of TARGETS) {
  for (const mode of ["proxy", "direct"]) {
    const samples = [];
    for (let i = 0; i < REPEATS; i++) {
      try {
        samples.push(mode === "proxy" ? await benchProxy(t.key) : await benchDirect(t.key));
      } catch (e) {
        samples.push({ error: String(e.message ?? e) });
      }
    }
    samples.forEach((s, i) => raw.push({ group: "full", label: t.label, mode, run: i, ...s }));
    const s = summarize(`${t.label} [${mode}]`, samples);
    results.push(s);
    console.log(
      `  ${s.label.padEnd(28)} runs=${s.runs} fail=${s.failures} avg=${s.avgMBps}MB/s min=${s.minMBps}MB/s ttfb=${s.avgTTFB}ms total=${s.avgTotal}ms size=${fmtBytes(s.bytes)} digests=${s.digests}`,
    );
  }
}

// ---- Range 分段对比（大文件 + 中等文件） ----
console.log("\n== Range 分段并发 ==");
for (const t of RANGED_TARGETS.filter((x) => x.label.includes("中等") || x.label.includes("大文件"))) {
  for (const mode of ["proxy", "direct"]) {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      try {
        samples.push(await benchRanged(t.key, mode, 4));
      } catch (e) {
        samples.push({ error: String(e.message ?? e) });
      }
    }
    const ok = samples.filter((s) => !s.error);
    const speeds = ok.map((s) => (s.bytes / 1024 / 1024) / (s.elapsed / 1000));
    const avg = speeds.length ? (speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(2) : "n/a";
    const min = speeds.length ? Math.min(...speeds).toFixed(2) : "n/a";
    const digests = new Set(ok.map((s) => s.digest)).size;
    const ratio = ok[0]?.expected ? (ok[0].bytes / ok[0].expected).toFixed(2) : "n/a";
    console.log(
      `  ${t.label} [${mode}/4段] fail=${samples.length - ok.length} avg=${avg}MB/s min=${min}MB/s bytes=${ok[0]?.bytes ?? 0}/expected=${ok[0]?.expected ?? 0} ratio=${ratio} statuses=${(ok[0]?.statuses ?? []).join(",")} digests=${digests}`,
    );
    samples.forEach((s, i) => raw.push({ group: "ranged", label: t.label, mode, run: i, ...s }));
    results.push({
      label: `${t.label} [${mode}/4段]`,
      runs: samples.length,
      failures: samples.length - ok.length,
      avgMBps: avg,
      minMBps: min,
      avgTTFB: "-",
      avgTotal: ok.length ? (ok.reduce((a, b) => a + b.elapsed, 0) / ok.length).toFixed(1) : "-",
      bytes: ok[0]?.bytes ?? 0,
      expected: ok[0]?.expected ?? 0,
      ratio,
      statuses: ok[0]?.statuses ?? [],
      digests,
    });
  }
}

// ---- 断点续传对比 ----
console.log("\n== 断点续传（断开后从偏移续传） ==");
for (const t of RESUME_TARGETS.filter((x) => x.label.includes("大文件") || x.label.includes("超大"))) {
  for (const mode of ["proxy", "direct"]) {
    const samples = [];
    for (let i = 0; i < 3; i++) {
      try {
        samples.push(await benchResume(t.key, mode, 1024 * 1024));
      } catch (e) {
        samples.push({ error: String(e.message ?? e) });
      }
    }
    const ok = samples.filter((s) => !s.error);
    const speeds = ok.map((s) => (s.bytes / 1024 / 1024) / (s.elapsed / 1000));
    const avg = speeds.length ? (speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(2) : "n/a";
    const ratio = ok[0]?.expected ? (ok[0].bytes / ok[0].expected).toFixed(2) : "n/a";
    console.log(
      `  ${t.label} [${mode}/续传] fail=${samples.length - ok.length} avg=${avg}MB/s bytes=${ok[0]?.bytes ?? 0}/expected=${ok[0]?.expected ?? 0} ratio=${ratio} statuses=${(ok[0]?.statuses ?? []).join(",")} digests=${new Set(ok.map((s) => s.digest)).size}`,
    );
    samples.forEach((s, i) => raw.push({ group: "resume", label: t.label, mode, run: i, ...s }));
    results.push({
      label: `${t.label} [${mode}/续传]`,
      runs: samples.length,
      failures: samples.length - ok.length,
      avgMBps: avg,
      minMBps: speeds.length ? Math.min(...speeds).toFixed(2) : "n/a",
      avgTTFB: "-",
      avgTotal: ok.length ? (ok.reduce((a, b) => a + b.elapsed, 0) / ok.length).toFixed(1) : "-",
      bytes: ok[0]?.bytes ?? 0,
      expected: ok[0]?.expected ?? 0,
      ratio,
      digests: new Set(ok.map((s) => s.digest)).size,
    });
  }
}

console.log("\n== 汇总 ==");
console.log(JSON.stringify(results, null, 2));

// 原始样本落盘（含每次的字节数/耗时/摘要/状态码，便于复核与复算）
const outPath = process.env.BENCH_OUT || ".audit/bench-raw.json";
try {
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        startedAt: new Date().toISOString(),
        repeats: REPEATS,
        summary: results,
        raw,
      },
      null,
      2,
    ),
    "utf8",
  );
  console.log(`\n原始样本已写入 ${outPath}（${raw.length} 条）`);
} catch (e) {
  console.log(`\n原始样本写入失败：${String(e.message ?? e)}`);
}
console.log("BENCH_DONE");
