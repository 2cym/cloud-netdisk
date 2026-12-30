/**
 * 阶段8：批量操作（批量移动 / 批量删除）。
 *
 * 覆盖三层：
 *   A. 纯逻辑（lib/file-batch.ts）：ids 解析/去重/上限、祖先连带、汇总；
 *   B. 集成（真实路由 + 真实 node:sqlite + 假 S3）：
 *      批量移动、批量删除、逐项结果、批次内同名互斥、祖先连带、循环检测、
 *      跨用户隔离、回收站保护、并发；
 *   C. 多节点隔离：批量移动同样**不触碰 B2**（nodeId / r2Key 不变）。
 *
 * 关键口径断言：
 *   - 批次内**互相同名**的条目移到同一目录，必须恰好一个成功
 *     （这要求逐条执行；一条 UPDATE...IN 会双双通过守卫）；
 *   - 祖先与子孙同时被选中时，**只移动祖先**，子孙跟随；
 *   - 逐项结果：一个失败不影响其余条目；
 *   - 批量移动是纯 D1 元数据操作，不改变 nodeId / r2Key。
 *
 * 全程使用假 S3，**不访问真实 B2、不消耗任何额度**。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const OWNER = "user-owner";
const OWNER_EMAIL = "owner@example.com";
const OTHER = "user-other";
const OTHER_EMAIL = "other@example.com";
const CONTENT = "0123456789ABCDEFGHIJ";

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

const batchRoute = await import("../app/api/files/batch/route.ts");
const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const {
  MAX_BATCH_SIZE,
  batchErrorStatus,
  parseBatchIds,
  selectTopLevelEntries,
  summarizeBatch,
} = await import("../lib/file-batch.ts");

let sqlite: DatabaseSync;
let s3A: FakeS3;
let s3B: FakeS3;

const NODE_A = "node-a";
const NODE_B = "node-b";

const here = path.dirname(fileURLToPath(import.meta.url));

function sessionAs(id: string, email: string) {
  state.session = { user: { id, email, name: id, role: "user" } };
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));
  s3A = await startFakeS3("BA");
  s3B = await startFakeS3("BB");

  const insertUser = sqlite.prepare(
    `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
     VALUES (?, ?, ?, 'x', 'user', 0, 1073741824, '[]', ?)`,
  );
  insertUser.run(OWNER, "所有者", OWNER_EMAIL, `sk_${OWNER}`);
  insertUser.run(OTHER, "另一个人", OTHER_EMAIL, `sk_${OTHER}`);

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES (?, ?, ?, 'us-west-004', 'ak', 'sk', ?, 1, ?)`,
    )
    .run(NODE_A, "节点A", s3A.url, "bucket-a", 1);
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active, is_default)
       VALUES (?, ?, ?, 'us-west-004', 'ak', 'sk', ?, 1, ?)`,
    )
    .run(NODE_B, "节点B", s3B.url, "bucket-b", 0);

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    B2_ENDPOINT: s3A.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "ak",
    B2_SECRET_ACCESS_KEY: "sk",
    B2_BUCKET_NAME: "bucket-a",
  };

  sessionAs(OWNER, OWNER_EMAIL);
});

after(async () => {
  await s3A?.close();
  await s3B?.close();
  sqlite?.close();
});

// ---------- 工具 ----------

function insertFile(opts: {
  id: string;
  userId?: string;
  parentId?: string | null;
  name: string;
  isFolder?: boolean;
  isDeleted?: boolean;
  nodeId?: string | null;
  r2Key?: string | null;
  size?: number;
}) {
  const now = Math.floor(Date.now() / 1000);
  sqlite
    .prepare(
      `INSERT INTO files (id, user_id, parent_id, name, is_folder, size, mime, r2_key, node_id, is_deleted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'text/plain', ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.id,
      opts.userId ?? OWNER,
      opts.parentId ?? null,
      opts.name,
      opts.isFolder ? 1 : 0,
      opts.size ?? 0,
      opts.r2Key ?? null,
      opts.nodeId ?? null,
      opts.isDeleted ? 1 : 0,
      now,
      now,
    );
  return opts.id;
}

function fileRow(id: string) {
  return sqlite.prepare("SELECT * FROM files WHERE id = ?").get(id) as any;
}

function batch(body: Record<string, unknown>) {
  return batchRoute.POST(
    new Request("http://localhost/api/files/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function uploadTo(name: string): Promise<string> {
  const res = await uploadRoute.PUT(
    new Request("http://localhost/api/upload?name=" + encodeURIComponent(name), {
      method: "PUT",
      body: CONTENT,
      headers: {
        "content-type": "text/plain",
        "content-length": String(Buffer.byteLength(CONTENT)),
      },
    }),
  );
  assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
  return ((await res.json()) as { id: string }).id;
}

// =====================================================================
// A. 纯逻辑
// =====================================================================

test("A1 parseBatchIds：去重但保序；上限；非法输入", () => {
  const ok = parseBatchIds(["a", "b", "a", "c"]);
  assert.equal(ok.ok, true);
  assert.deepEqual((ok as any).ids, ["a", "b", "c"], "去重且保序");

  assert.equal(parseBatchIds([]).ok, false, "空数组必须拒绝");
  assert.equal(parseBatchIds("a" as any).ok, false, "非数组必须拒绝");
  assert.equal(parseBatchIds([123] as any).ok, false, "非字符串元素必须拒绝");
  assert.equal(parseBatchIds(["a", ""] as any).ok, false, "空字符串必须拒绝");

  const tooMany = parseBatchIds(
    Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => `f${i}`),
  );
  assert.equal(tooMany.ok, false, "超过上限必须拒绝");
  const atLimit = parseBatchIds(
    Array.from({ length: MAX_BATCH_SIZE }, (_, i) => `f${i}`),
  );
  assert.equal(atLimit.ok, true, "正好到上限应放行");
});

test("A2 selectTopLevelEntries：祖先被选中时，子孙归为「随祖先走」", () => {
  // A（文件夹）→ B → C；另有 D
  const chains: Record<string, string[]> = {
    A: [],
    B: ["A"],
    C: ["A", "B"],
    D: [],
  };
  const ancestorsOf = (id: string) => chains[id] ?? [];

  const r1 = selectTopLevelEntries(["A", "B", "C"], ancestorsOf);
  assert.deepEqual(r1.topLevel, ["A"], "只处理顶层项");
  assert.deepEqual(r1.inherited, ["B", "C"], "B、C 随祖先走");

  const r2 = selectTopLevelEntries(["B", "C"], ancestorsOf);
  assert.deepEqual(r2.topLevel, ["B"], "A 未被选中时 B 是顶层");
  assert.deepEqual(r2.inherited, ["C"]);

  const r3 = selectTopLevelEntries(["C"], ancestorsOf);
  assert.deepEqual(r3.topLevel, ["C"], "祖先都没被选中时自己是顶层");
});

test("A3 summarizeBatch：成功/失败计数正确", () => {
  const s = summarizeBatch([
    { id: "1", ok: true },
    { id: "2", ok: false, error: "name_conflict" },
    { id: "3", ok: true },
  ]);
  assert.equal(s.succeeded, 2);
  assert.equal(s.failed, 1);
  assert.equal(s.results.length, 3);
});

test("A4 batchErrorStatus：状态码映射", () => {
  assert.equal(batchErrorStatus("invalid_request").status, 400);
  assert.equal(batchErrorStatus("invalid_parent").status, 400);
  assert.equal(batchErrorStatus("move_cycle").status, 400);
  assert.equal(batchErrorStatus("name_conflict").status, 409);
  assert.equal(batchErrorStatus("not_found").status, 404);
});

// =====================================================================
// B. 集成
// =====================================================================

test("B1 批量移动：多个文件移到同一目录，逐项成功", async () => {
  const target = insertFile({ id: "t1", name: "目标1", isFolder: true });
  const a = insertFile({ id: "bm-a", name: "甲.txt" });
  const b = insertFile({ id: "bm-b", name: "乙.txt" });

  const res = await batch({ action: "move", ids: [a, b], targetParentId: target });
  assert.equal(res.status, 200);
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 2);
  assert.equal(data.failed, 0);
  assert.equal(fileRow(a).parent_id, target);
  assert.equal(fileRow(b).parent_id, target);
});

test("B2 批次内互相同名：恰好一个成功，目标目录不留两个同名", async () => {
  const target = insertFile({ id: "t2", name: "目标2", isFolder: true });
  const d1 = insertFile({ id: "bm-d1", name: "同名源1", isFolder: true });
  const d2 = insertFile({ id: "bm-d2", name: "同名源2", isFolder: true });
  const a = insertFile({ id: "bm-sa", parentId: d1, name: "撞名.txt" });
  const b = insertFile({ id: "bm-sb", parentId: d2, name: "撞名.txt" });

  const res = await batch({ action: "move", ids: [a, b], targetParentId: target });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded + data.failed, 2, "两项都要有结果");
  assert.equal(data.succeeded, 1, "批次内同名必须恰好一个成功");
  assert.equal(data.failed, 1, "另一个应因同名冲突失败");

  const conflictItem = data.results.find((r: any) => !r.ok);
  assert.equal(conflictItem.error, "name_conflict");

  const sameCnt = (
    sqlite
      .prepare(
        "SELECT COUNT(*) c FROM files WHERE parent_id = ? AND name = '撞名.txt' AND is_deleted = 0",
      )
      .get(target) as any
  ).c;
  assert.equal(sameCnt, 1, "目标目录绝不能出现两个同名条目");
});

test("B3 祖先与子孙同时被选中：只移动祖先，子孙跟随", async () => {
  const target = insertFile({ id: "t3", name: "目标3", isFolder: true });
  const folder = insertFile({ id: "bm-f", name: "文件夹A", isFolder: true });
  const child = insertFile({ id: "bm-c", parentId: folder, name: "里面.txt" });

  const res = await batch({ action: "move", ids: [folder, child], targetParentId: target });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 2, "两项都算成功（子孙随祖先走）");

  assert.equal(fileRow(folder).parent_id, target, "祖先被移动");
  assert.equal(
    fileRow(child).parent_id,
    folder,
    "子孙的 parent_id 不变（它仍在文件夹里，跟着文件夹一起走了）",
  );
});

test("B4 批量删除：软删除到回收站；文件夹连带整棵子树", async () => {
  const folder = insertFile({ id: "bd-f", name: "待删文件夹", isFolder: true });
  // 子级必须是文件夹，否则 collectSubtree 不会继续下钻（文件不会有子级）
  const child = insertFile({
    id: "bd-c",
    parentId: folder,
    name: "子文件夹",
    isFolder: true,
  });
  const grand = insertFile({ id: "bd-g", parentId: child, name: "孙.txt" });
  const single = insertFile({ id: "bd-s", name: "待删单文件.txt" });

  const res = await batch({ action: "delete", ids: [folder, single] });
  assert.equal(res.status, 200);
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 2);
  assert.equal(data.failed, 0);

  for (const id of [folder, child, grand, single]) {
    assert.equal(fileRow(id).is_deleted, 1, `${id} 应被软删除`);
  }
  assert.ok(data.deleted >= 4, "删除计数应含子树");
});

test("B5 批量删除：祖先与子孙同时被选中，不重复计数且结果正确", async () => {
  const folder = insertFile({ id: "bd2-f", name: "待删2", isFolder: true });
  const child = insertFile({ id: "bd2-c", parentId: folder, name: "子2.txt" });

  const res = await batch({ action: "delete", ids: [folder, child] });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 2);
  assert.equal(data.failed, 0);
  assert.equal(fileRow(folder).is_deleted, 1);
  assert.equal(fileRow(child).is_deleted, 1);
  assert.ok(data.deleted <= 2, "去重后不应重复计数（实际 ${data.deleted}）");
});

test("B6 一个失败不影响其余条目：跨用户条目失败，其余成功", async () => {
  const target = insertFile({ id: "t6", name: "目标6", isFolder: true });
  const mine = insertFile({ id: "bm-mine", name: "我的.txt" });
  const theirs = insertFile({
    id: "bm-theirs",
    userId: OTHER,
    name: "别人的.txt",
  });

  const res = await batch({
    action: "move",
    ids: [mine, theirs],
    targetParentId: target,
  });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 1, "自己的条目应成功");
  assert.equal(data.failed, 1, "别人的条目应失败");

  const failed = data.results.find((r: any) => !r.ok);
  assert.equal(failed.id, theirs);
  assert.equal(failed.error, "not_found", "别人的条目表现为「不存在」，不泄露其存在性");
  assert.equal(fileRow(theirs).parent_id, null, "别人的条目不得被移动");
});

test("B7 回收站里的条目不可批量移动 / 删除", async () => {
  const target = insertFile({ id: "t7", name: "目标7", isFolder: true });
  const trashed = insertFile({
    id: "bm-trashed",
    name: "已删.txt",
    isDeleted: true,
  });

  const moveRes = await batch({
    action: "move",
    ids: [trashed],
    targetParentId: target,
  });
  const moveData = (await moveRes.json()) as any;
  assert.equal(moveData.succeeded, 0);
  assert.equal(moveData.failed, 1);
  assert.equal(moveData.results[0].error, "not_found");
  assert.equal(fileRow(trashed).parent_id, null, "回收站条目不得被移动");

  const delRes = await batch({ action: "delete", ids: [trashed] });
  const delData = (await delRes.json()) as any;
  assert.equal(delData.succeeded, 0);
  assert.equal(delData.failed, 1);
});

test("B8 循环检测：文件夹不能批量移进自己的子孙", async () => {
  const parent = insertFile({ id: "bc-p", name: "环父", isFolder: true });
  const child = insertFile({ id: "bc-c", parentId: parent, name: "环子", isFolder: true });
  const target = insertFile({ id: "t8", name: "目标8", isFolder: true });

  const res = await batch({
    action: "move",
    ids: [parent],
    targetParentId: child,
  });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 0);
  assert.equal(data.failed, 1);
  assert.equal(data.results[0].error, "move_cycle");
  assert.equal(fileRow(parent).parent_id, null, "被拒后 parent_id 不变");
});

test("B9 目标目录无效 → 400（不是逐项失败，而是整体拒绝）", async () => {
  const a = insertFile({ id: "b9-a", name: "甲9.txt" });

  const missing = await batch({
    action: "move",
    ids: [a],
    targetParentId: "no-such-dir",
  });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as any).error, "invalid_parent");

  // 别人的目录
  const otherFolder = insertFile({
    id: "b9-other",
    userId: OTHER,
    name: "别人的目录",
    isFolder: true,
  });
  const cross = await batch({
    action: "move",
    ids: [a],
    targetParentId: otherFolder,
  });
  assert.equal(cross.status, 400);
  assert.equal(fileRow(a).parent_id, null, "不得移进别人的目录");
});

test("B10 参数非法 → 400", async () => {
  const badAction = await batch({ action: "copy", ids: ["x"] });
  assert.equal(badAction.status, 400);

  const badIds = await batch({ action: "move", ids: "not-an-array" });
  assert.equal(badIds.status, 400);

  const emptyIds = await batch({ action: "move", ids: [] });
  assert.equal(emptyIds.status, 400);
});

test("B11 移动到根目录：targetParentId 显式传 null", async () => {
  const folder = insertFile({ id: "b11-f", name: "上来", isFolder: true });
  const f = insertFile({ id: "b11-x", parentId: folder, name: "回来.txt" });

  const res = await batch({ action: "move", ids: [f], targetParentId: null });
  const data = (await res.json()) as any;
  assert.equal(data.succeeded, 1);
  assert.equal(fileRow(f).parent_id, null);
});

test("B12 并发批量：两个批次同时移到同一目录，同名条目恰好一个成功", async () => {
  const target = insertFile({ id: "t12", name: "目标12", isFolder: true });
  const a = insertFile({ id: "b12-a", name: "并发12.txt" });
  const b = insertFile({ id: "b12-b", name: "并发12.txt" });

  const [r1, r2] = await Promise.all([
    batch({ action: "move", ids: [a], targetParentId: target }),
    batch({ action: "move", ids: [b], targetParentId: target }),
  ]);
  const d1 = (await r1.json()) as any;
  const d2 = (await r2.json()) as any;
  const totalSucceeded = d1.succeeded + d2.succeeded;
  assert.equal(totalSucceeded, 1, `并发下应恰好一个成功，实际 ${totalSucceeded}`);

  const cnt = (
    sqlite
      .prepare(
        "SELECT COUNT(*) c FROM files WHERE parent_id = ? AND name = '并发12.txt' AND is_deleted = 0",
      )
      .get(target) as any
  ).c;
  assert.equal(cnt, 1, "目标目录同名行数必须为 1");
});

test("B13 批量移动后仍可正常下载（不破坏读取链路）", async () => {
  const target = insertFile({ id: "t13", name: "目标13", isFolder: true });
  const fileId = await uploadTo("批量下载.txt");

  await batch({ action: "move", ids: [fileId], targetParentId: target });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), CONTENT);
});

// =====================================================================
// C. 多节点隔离：批量移动同样不触碰 B2
// =====================================================================

test("C1 批量移动后，文件仍留在原节点：nodeId / r2Key 不变，其它节点零请求", async () => {
  const target = insertFile({ id: "c1-t", name: "节点目标", isFolder: true });
  const fileId = await uploadTo("批量多节点.txt");
  const before = fileRow(fileId);

  const objectsBefore = [...s3A.objects.keys()];
  assert.ok(
    objectsBefore.some((k) => k.includes(before.r2_key)),
    "对象应存在于节点 A 的桶里",
  );

  const s3BBefore = s3B.requests.length;
  const res = await batch({ action: "move", ids: [fileId], targetParentId: target });
  assert.equal(res.status, 200);

  const after = fileRow(fileId);
  assert.equal(after.node_id, before.node_id, "nodeId 不得改变");
  assert.equal(after.r2_key, before.r2_key, "r2Key 不得改变");
  assert.equal(
    s3B.requests.length,
    s3BBefore,
    "批量移动不得向其它节点发起任何请求",
  );
  assert.equal(
    [...s3B.objects.keys()].filter((k) => k.includes(after.r2_key)).length,
    0,
    "对象绝不能出现在节点 B",
  );
});

test("C2 批量删除不触碰 B2：对象仍在原节点，只改 D1 标记", async () => {
  const fileId = await uploadTo("批量删除多节点.txt");
  const before = fileRow(fileId);

  const s3BBefore = s3B.requests.length;
  const s3AObjectsBefore = [...s3A.objects.keys()].length;

  const res = await batch({ action: "delete", ids: [fileId] });
  assert.equal(res.status, 200);

  assert.equal(fileRow(fileId).is_deleted, 1, "D1 标记已置");
  assert.equal(fileRow(fileId).node_id, before.node_id, "nodeId 不变");
  assert.equal(fileRow(fileId).r2_key, before.r2_key, "r2Key 不变");
  assert.equal(
    s3B.requests.length,
    s3BBefore,
    "批量删除不得向其它节点发起请求",
  );
  assert.equal(
    [...s3A.objects.keys()].length,
    s3AObjectsBefore,
    "软删除不删 B2 对象（回收站恢复需要它）",
  );
});
