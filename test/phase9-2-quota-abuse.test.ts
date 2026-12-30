/**
 * Phase 9.2 · 独立最终审计：配额滥用的三个攻击面。
 *
 * 本文件不重复 Phase 9.1 的测试，而是独立攻击 Phase 9.1 修复后的配额机制，
 * 目标是在**真实路由 + 真实 SQLite + 假 S3** 上证明或证伪以下命题。
 *
 * A-1（高）· 直传预签名 URL 在有效期内可被**重复下载**，
 *      而应用只在**签发时**扣一次额度 → 每日下载限额只约束「签发次数」，
 *      不约束「实际下载次数」→ 限额可被绕过。
 *      （这是 S3 预签名 URL 的标准语义，属**继承性设计缺口**，非 Phase 9.1 引入。）
 *
 * A-2（中）· 配额「预扣」与「归还」使用的 **UTC 日键不是同一个**：
 *      预扣用调用时刻的日，释放也用调用时刻的日。
 *      跨 UTC 零点时，失败请求的归还会写到**新一天**的行上，
 *      昨天预扣的用量**永远不归零**（误扣）；
 *      同时新一天里其它请求的用量会被这次「跨日归还」减掉（轻微绕过）。
 *
 * A-3（低-中）· 上游 body **提前结束**时（连接中断 / 对象被截断），
 *      已预扣的额度不会归还（流内错误无法回传给路由层）→ 误扣。
 *
 * A-4 · 并发归还的正确性：多个请求各自失败时，归还量必须精确对应各自的预扣量。
 *
 * 本文件全程使用假 S3，**不访问真实 B2、不消耗任何额度**。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const MAIN_ADMIN_EMAIL = "cymcmx@outlook.com";
const USER_Q = "user-q";
const EMAIL_Q = "quota-user@example.com";

const LINE = "0123456789ABCDEFGHIJ"; // 20 bytes
const CONTENT_60 = LINE + LINE + LINE; // 60 bytes

const state: { env: any; session: any } = { env: null, session: null };

mock.module("@opennextjs/cloudflare", {
  namedExports: {
    getCloudflareContext: async () => ({ env: state.env, ctx: {}, cf: {} }),
  },
});

mock.module("@/lib/auth", {
  namedExports: {
    createAuth: () => ({ auth: async () => state.session }),
  },
});

const downloadRoute = await import("../app/api/download/[id]/route.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const { utcDayKey, reserveDownloadQuota, releaseDownloadQuota } = await import(
  "../lib/download-quota.ts"
);
const { getDb } = await import("../lib/db.ts");

let sqlite: DatabaseSync;
let s3: FakeS3;
/** drizzle db（reserve/release 需要的是 drizzle 形状，不是 node:sqlite 句柄） */
let davDb: any;

const NODE = "node-q";
const BUCKET = "bucket-q";
const here = path.dirname(fileURLToPath(import.meta.url));

function usageOf(userId: string, day: string = utcDayKey()): number {
  const row = sqlite
    .prepare("SELECT bytes FROM download_quota_usage WHERE user_id = ? AND day = ?")
    .get(userId, day) as any;
  return row ? Number(row.bytes) : 0;
}

function usageRows(userId: string): number {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS n FROM download_quota_usage WHERE user_id = ?")
    .get(userId) as any;
  return Number(row?.n ?? 0);
}

function setQuota(userId: string, bytes: number | null) {
  sqlite
    .prepare("UPDATE users SET download_quota_bytes = ? WHERE id = ?")
    .run(bytes, userId);
}

function resetUsage(userId: string) {
  sqlite.prepare("DELETE FROM download_quota_usage WHERE user_id = ?").run(userId);
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3 = await startFakeS3("Q");

  const passwordHash = await hashPassword("dav-password-123");
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, download_quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, '[]', ?)`,
    )
    .run(USER_Q, "配额用户", EMAIL_Q, passwordHash, "user", 1073741824, 1000, "sk_q_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES (?, ?, ?, 'us-west-004', 'ak', 'sk', ?, 1, 1)`,
    )
    .run(NODE, "节点Q", s3.url, BUCKET);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak",
    B2_SECRET_ACCESS_KEY: "sk",
    B2_BUCKET_NAME: BUCKET,
  };
  state.session = {
    user: { id: USER_Q, email: EMAIL_Q, name: "配额用户", role: "user", permissions: "[]" },
  };

  davDb = getDb(state.env);
});

after(async () => {
  await s3?.close();
  sqlite?.close();
});

function seedFile(id: string, r2Key: string, size = CONTENT_60.length) {
  s3.objects.set(`${BUCKET}/${r2Key}`, {
    body: Buffer.from(CONTENT_60, "utf8"),
    contentType: "text/plain",
  });
  sqlite
    .prepare(
      `INSERT INTO files (id, name, user_id, size, mime, r2_key, node_id, is_folder, is_deleted, thumbnail_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'text/plain', ?, ?, 0, 0, NULL, 0, 0)`,
    )
    .run(id, `${id}.txt`, USER_Q, size, r2Key, NODE);
  return id;
}

// =====================================================================
// A-1 · 直传预签名 URL 可被重复下载 → 限额只约束签发次数
// =====================================================================

test("A-1 直传：同一个预签名 URL 可被多次完整下载，而应用只扣了一次额度", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);
  const fileId = seedFile("file-direct", "obj-direct");

  // 一次下载请求 → 302 + 预签名 Location
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}`),
    { params: { id: fileId } },
  );
  assert.equal(res.status, 302, `无 Range 时应走直传（302），实际 ${res.status}`);
  const location = res.headers.get("location");
  assert.ok(location, "直传必须返回预签名 Location");

  const usedAfterSign = usageOf(USER_Q);
  assert.equal(usedAfterSign, CONTENT_60.length, "签发时应按文件大小扣一次额度");

  // 关键攻击：同一个预签名 URL 被反复使用。
  // 真实 B2 的预签名签名在有效期内一直有效（这是 S3 语义），
  // 假 S3 不验签，但同样按 URL 里的 key 返回完整对象 → 可如实复刻该行为。
  const repeats = 5;
  for (let i = 0; i < repeats; i++) {
    const up: Response = await fetch(location as string);
    assert.equal(up.status, 200, `第 ${i + 1} 次使用预签名 URL 应仍能取到完整对象`);
    const buf = Buffer.from(await up.arrayBuffer());
    assert.equal(buf.length, CONTENT_60.length, "每次都取到完整文件");
  }

  // 应用侧只扣了一次
  assert.equal(
    usageOf(USER_Q),
    usedAfterSign,
    "应用侧只按「签发次数」扣一次，重复下载不再扣费",
  );

  // 但上游实际传输了 (repeats + 1) 份
  const getCount = s3.requests.filter((r) => r.method === "GET").length;
  assert.ok(
    getCount >= repeats,
    `上游实际被读取了 ${getCount} 次（应用侧一次都没向 B2 发过请求），而应用只扣了一次 → 限额被绕过`,
  );

  // 结论性断言：限额无法约束实际下载量
  const accountedBytes = usageOf(USER_Q);
  const actualBytes = getCount * CONTENT_60.length;
  assert.ok(
    actualBytes > accountedBytes,
    `实际传输 ${actualBytes} 字节 > 计入 ${accountedBytes} 字节 —— 限额对直传路径无效`,
  );
});

// =====================================================================
// A-2 · 跨 UTC 零点的归还错配
// =====================================================================

test("A-2 归还必须落在与预扣相同的 UTC 日键上（跨零点不得错配）", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);

  // 模拟「昨天 23:59:59 预扣」：按昨天的日键写入用量
  const yesterday = (() => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 1);
    return utcDayKey(d);
  })();
  sqlite
    .prepare(
      "INSERT INTO download_quota_usage (user_id, day, bytes) VALUES (?, ?, ?) ON CONFLICT(user_id, day) DO UPDATE SET bytes = bytes + ?",
    )
    .run(USER_Q, yesterday, 500, 500);

  // 失败请求在「今天 00:00:01」归还：**必须用预扣时的那个日键**。
  // 修复前 releaseDownloadQuota 默认取「释放时刻」的日键 → 写到今天，
  // 昨天的用量永远不归零（误扣），且今天其它请求的用量会被这次归还减掉（轻微绕过）。
  await releaseDownloadQuota(davDb, USER_Q, 500, yesterday);

  assert.equal(
    usageOf(USER_Q, yesterday),
    0,
    "昨天的用量必须被归还（归还必须落在与预扣相同的日键上）",
  );
  assert.equal(
    usageRows(USER_Q),
    1,
    "归还不得凭空创建新一天的行（否则会减掉新一天其它请求的用量）",
  );
});

test("A-6 护栏：所有出口的归还调用必须显式传入预扣时的日键", async () => {
  const fs = await import("node:fs");
  const targets = [
    "lib/webdav/handler.ts",
    "app/api/download/[id]/route.ts",
    "app/api/open/download/[id]/route.ts",
    "app/api/s/[token]/download/route.ts",
    "app/api/preview/[id]/route.ts",
  ];
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(here, "..", rel), "utf8");
    const calls = src.match(/releaseDownloadQuota\([^)]*\)/g) ?? [];
    assert.ok(calls.length > 0, `${rel} 应当有归还调用（若无则说明该出口的语义变了）`);
    for (const call of calls) {
      assert.ok(
        /day\s*[,)]/.test(call),
        `${rel} 的归还调用必须传入预扣时的日键（跨 UTC 零点会错配）：${call}`,
      );
    }
  }
});

test("A-7 护栏：归还调用之后必须立即返回/抛出，或进入「降级重预扣」路径", async () => {
  const fs = await import("node:fs");
  const targets = [
    "lib/webdav/handler.ts",
    "app/api/download/[id]/route.ts",
    "app/api/open/download/[id]/route.ts",
    "app/api/s/[token]/download/route.ts",
    "app/api/preview/[id]/route.ts",
  ];
  for (const rel of targets) {
    const lines = fs
      .readFileSync(path.join(here, "..", rel), "utf8")
      .split("\n");
    lines.forEach((line, i) => {
      if (!line.includes("releaseDownloadQuota(")) return;
      // 往后找下一个非空行
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      const next = (lines[j] ?? "").trim();
      // 往后扫描，直到遇到「终止」或「重新预扣」：
      //   - return/throw  → 这次归还之后请求必然终止，不会再归还第二次；
      //   - 新的 reserveDownloadQuota → 降级重预扣路径（直传失败 → 中转），
      //     新预扣对应新的归还，互不干扰。
      // 中间可以有其它清理语句（如 releaseShareDownload 释放分享槽位），
      // 那属于另一种资源，不影响字节配额。
      let terminated = false;
      for (let k = j; k < Math.min(lines.length, j + 12); k++) {
        const l = lines[k];
        if (/\breturn\b/.test(l) || /\bthrow\b/.test(l)) {
          terminated = true;
          break;
        }
        if (l.includes("reserveDownloadQuota(")) {
          terminated = true;
          break;
        }
      }
      assert.ok(
        terminated,
        `${rel}:${i + 1} 的归还之后必须最终 return/throw 或进入「重新预扣」路径；` +
          `否则同一请求可能被归还两次（重复归还会抹掉其它请求的用量 → 配额可被凭空抹掉）。` +
          `实际下一行：${next}`,
      );
    });
  }
});

test("A-3 归还必须落在与预扣相同的日键上（reserve 应返回该日键）", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 1000);

  const r = await reserveDownloadQuota(davDb, USER_Q, EMAIL_Q, 300);
  assert.equal(r.ok, true, "预扣应成功");

  const day = (r as any).day;
  assert.equal(
    day,
    utcDayKey(),
    "reserveDownloadQuota 必须返回它使用的日键，调用方才能在归还时用同一个键",
  );
});

// =====================================================================
// A-4 · 并发归还的正确性
// =====================================================================

test("A-4 并发请求各自失败时，归还量必须精确对应各自的预扣量", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 100000);

  // 三个请求各自预扣不同字节数
  const amounts = [100, 200, 300];
  const results = await Promise.all(
    amounts.map((n) => reserveDownloadQuota(davDb, USER_Q, EMAIL_Q, n)),
  );
  for (const r of results) assert.equal(r.ok, true, "预扣应成功");
  assert.equal(usageOf(USER_Q), 600, "三次预扣后用量应为 600");

  // 全部失败 → 全部归还
  for (const n of amounts) {
    await releaseDownloadQuota(davDb, USER_Q, n);
  }
  assert.equal(usageOf(USER_Q), 0, "全部归还后用量应为 0");
});

test("A-5 事实记录：当前实现的归还**不具备幂等性**（Phase 10 加固缺口）", async () => {
  resetUsage(USER_Q);
  setQuota(USER_Q, 100000);

  await reserveDownloadQuota(davDb, USER_Q, EMAIL_Q, 100);
  await reserveDownloadQuota(davDb, USER_Q, EMAIL_Q, 400);
  assert.equal(usageOf(USER_Q), 500);

  // 第一次请求失败，归还它自己的 100
  await releaseDownloadQuota(davDb, USER_Q, 100);
  assert.equal(usageOf(USER_Q), 400, "归还 100 后应剩 400");

  // **重复归还**（同一请求被归还两次）→ 会把第二个请求的用量也减掉。
  //
  // 【当前是否可利用】**不可达**：所有出口的归还调用都在互斥分支里、
  // 且归还之后立即 return（见 A-7 静态护栏），同一请求只可能归还一次。
  // 【为什么仍要记录】一旦将来有人在同一请求里调用两次归还，
  // 就会凭空抹掉其它请求的用量 → 配额被放大 → 限额被绕过。
  // 【彻底修复需要什么】归还必须与「具体那一次预扣」绑定且幂等，
  // 即需要**预扣明细 / 归还令牌**（数据库迁移）→ 见 Phase 10 方案。
  await releaseDownloadQuota(davDb, USER_Q, 100);
  assert.equal(
    usageOf(USER_Q),
    300,
    "记录当前行为：重复归还会减少总量（当前不可达，但缺少机制保障）",
  );
});
