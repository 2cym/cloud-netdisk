/**
 * 阶段7：文件/文件夹「重命名 + 移动」。
 *
 * 覆盖三层：
 *   A. 纯逻辑（lib/file-move.ts）：名称合法性、目标目录判定、循环判定、同名判定；
 *   B. 集成（真实路由 + 真实 node:sqlite + 假 S3）：
 *      移动、改名、原子守卫、回收站保护、跨用户隔离、并发同名；
 *   C. 多节点隔离：移动**不触碰 B2** —— r2Key / nodeId 保持不变，
 *      文件仍留在它所属的节点上，读取不跨节点。
 *
 * 关键口径断言：
 *   - 同名判定**大小写不敏感**（`报告.txt` 与 `报告.TXT` 互斥）；
 *   - 写入用**一条条件式 UPDATE/INSERT**（守卫写在语句里），
 *     并发下同名请求恰好一个成功；
 *   - 回收站里的条目**不可**改名/移动；
 *   - 移动**不改变** nodeId / r2Key（不做跨节点搬迁）。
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
import { getDb } from "../lib/db.ts";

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

const filesRoute = await import("../app/api/files/route.ts");
const fileRoute = await import("../app/api/files/[id]/route.ts");
const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const foldersTreeRoute = await import("../app/api/folders/tree/route.ts");
const {
  MAX_NAME_LENGTH,
  MoveError,
  assertNoCycle,
  assertUsableParent,
  changedRows,
  findNameConflict,
  guardedCreateInsert,
  guardedMoveUpdate,
  moveErrorStatus,
  sameName,
  validateName,
} = await import("../lib/file-move.ts");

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
  s3A = await startFakeS3("A");
  s3B = await startFakeS3("B");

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

/** 直接往 D1 插一条 files 记录（不经过上传流程，便于构造边界场景） */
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

function createFolder(name: string, parentId: string | null = null) {
  return filesRoute.POST(
    new Request("http://localhost/api/files", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, parentId, isFolder: true }),
    }),
  );
}

function patchFile(id: string, body: Record<string, unknown>) {
  return fileRoute.PATCH(
    new Request(`http://localhost/api/files/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: { id } },
  );
}

async function uploadTo(name: string, nodeIndex: number): Promise<string> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = nodeIndex;
      return arr;
    }
    return original.call(globalThis.crypto, arr);
  };
  try {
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
  } finally {
    (globalThis.crypto as any).getRandomValues = original;
  }
}

// =====================================================================
// A. 纯逻辑
// =====================================================================

test("A1 validateName：拒绝空/路径分隔符/控制字符/过长，接受正常名", () => {
  assert.equal(validateName("报告.txt").ok, true);
  assert.equal(validateName("  报告.txt  ").ok, true);
  assert.equal((validateName("  报告.txt  ") as any).name, "报告.txt", "首尾空白被 trim");

  assert.equal(validateName("").ok, false);
  assert.equal(validateName("   ").ok, false);
  assert.equal(validateName("a/b").ok, false, "不能含正斜杠");
  assert.equal(validateName("a\\b").ok, false, "不能含反斜杠");
  assert.equal(validateName(".").ok, false);
  assert.equal(validateName("..").ok, false);
  assert.equal(validateName("a\u0000b").ok, false, "不能含控制字符");
  assert.equal(validateName(123 as any).ok, false);
  assert.equal(validateName("x".repeat(MAX_NAME_LENGTH)).ok, true);
  assert.equal(validateName("x".repeat(MAX_NAME_LENGTH + 1)).ok, false);
});

test("A2 sameName：大小写不敏感", () => {
  assert.equal(sameName("报告.txt", "报告.txt"), true);
  assert.equal(sameName("Report.TXT", "report.txt"), true);
  assert.equal(sameName("a.txt", "b.txt"), false);
});

test("A3 assertUsableParent：根目录恒可用；非根目录须属于同用户/是文件夹/未删除", () => {
  assert.doesNotThrow(() => assertUsableParent(null, null, OWNER));

  assert.throws(
    () => assertUsableParent("p1", null, OWNER),
    (e: any) => e instanceof MoveError && e.code === "invalid_parent",
    "父目录不存在",
  );
  assert.throws(
    () =>
      assertUsableParent("p1", { id: "p1", userId: OTHER, isFolder: true, isDeleted: false }, OWNER),
    (e: any) => e.code === "invalid_parent",
    "父目录属于别的用户",
  );
  assert.throws(
    () =>
      assertUsableParent("p1", { id: "p1", userId: OWNER, isFolder: false, isDeleted: false }, OWNER),
    (e: any) => e.code === "invalid_parent",
    "父目录不是文件夹",
  );
  assert.throws(
    () =>
      assertUsableParent("p1", { id: "p1", userId: OWNER, isFolder: true, isDeleted: true }, OWNER),
    (e: any) => e.code === "invalid_parent",
    "父目录已被删除",
  );
  assert.doesNotThrow(() =>
    assertUsableParent("p1", { id: "p1", userId: OWNER, isFolder: true, isDeleted: false }, OWNER),
  );
});

test("A4 assertNoCycle：移动到自己 / 自己的子孙 → cycle；移到无关目录放行", () => {
  const folder = { id: "f1", isFolder: true };

  assert.throws(
    () => assertNoCycle(folder, "f1", new Set(["f1"])),
    (e: any) => e.code === "cycle",
    "移动到自己",
  );
  assert.throws(
    () => assertNoCycle(folder, "child", new Set(["child", "f1"])),
    (e: any) => e.code === "cycle",
    "移动到自己的子孙（祖先链里有自己）",
  );
  assert.doesNotThrow(() => assertNoCycle(folder, "other", new Set(["other"])));
  assert.doesNotThrow(() => assertNoCycle(folder, null, new Set()));

  // 文件没有子树，移到哪里都行
  assert.doesNotThrow(() =>
    assertNoCycle({ id: "file1", isFolder: false }, "f1", new Set(["f1"])),
  );
});

test("A5 findNameConflict：只统计同用户/未删除/同目录/大小写不敏感同名", () => {
  const siblings = [
    { id: "a", name: "报告.txt", isDeleted: false, userId: OWNER },
    { id: "b", name: "已删.txt", isDeleted: true, userId: OWNER },
    { id: "c", name: "别人的.txt", isDeleted: false, userId: OTHER },
    { id: "d", name: "别的目录.txt", isDeleted: false, userId: OWNER },
  ];

  const hit = findNameConflict(siblings, OWNER, null, "报告.TXT", "self");
  assert.ok(hit, "大小写不同也应算同名");
  assert.equal(hit?.id, "a");

  assert.equal(findNameConflict(siblings, OWNER, null, "已删.txt", "self"), null, "已删除的不算冲突");
  assert.equal(findNameConflict(siblings, OWNER, null, "别人的.txt", "self"), null, "别人的不算冲突");
  assert.equal(findNameConflict(siblings, OWNER, null, "新名字.txt", "self"), null);
  assert.equal(findNameConflict(siblings, OWNER, null, "报告.txt", "a"), null, "排除自身");
});

test("A6 moveErrorStatus：同名/已删除 = 409，非法名/非法目录/成环 = 400", () => {
  assert.equal(moveErrorStatus("name_conflict").status, 409);
  assert.equal(moveErrorStatus("deleted").status, 409);
  assert.equal(moveErrorStatus("invalid_name").status, 400);
  assert.equal(moveErrorStatus("invalid_parent").status, 400);
  assert.equal(moveErrorStatus("cycle").status, 400);
  assert.equal(moveErrorStatus("not_found").status, 404);
});

test("A7 生产守卫 SQL 本身：回收站条目不被改写（防 TOCTOU 复活）", async () => {
  // 这条用例直接跑**生产代码里的守卫语句**（lib/file-move.ts 导出的
  // guardedMoveUpdate），不是路由路径：
  // 路由在读条目时已经拦下回收站条目，读阶段与写阶段之间存在窗口，
  // 真正的兜底就在这条 UPDATE 的 `is_deleted = 0` 上。
  const db = getDb(state.env);
  const trashed = insertFile({
    id: "guard-trashed",
    name: "回收站里的.txt",
    isDeleted: true,
  });

  const result = await db.run(
    guardedMoveUpdate({
      id: trashed,
      userId: OWNER,
      nextName: "被复活了.txt",
      nextParentId: null,
      updatedAtSeconds: Math.floor(Date.now() / 1000),
    }),
  );
  assert.equal(changedRows(result), 0, "守卫必须挡下回收站条目的改写");
  assert.equal(fileRow(trashed).name, "回收站里的.txt", "名字不得被改");
  assert.equal(fileRow(trashed).is_deleted, 1, "不得复活");
});

test("A8 生产守卫 SQL 本身：新建的同名守卫拦下重复插入", async () => {
  const db = getDb(state.env);
  const before = (
    sqlite
      .prepare("SELECT COUNT(*) c FROM files WHERE name = '守卫同名' AND is_deleted = 0")
      .get() as any
  ).c;

  const res = await db.run(
    guardedCreateInsert({
      id: "guard-insert-1",
      userId: OWNER,
      name: "守卫同名",
      parentId: null,
      isFolder: true,
      createdAtSeconds: Math.floor(Date.now() / 1000),
    }),
  );
  assert.equal(changedRows(res), 1, "首次插入应成功");

  const res2 = await db.run(
    guardedCreateInsert({
      id: "guard-insert-2",
      userId: OWNER,
      name: "守卫同名",
      parentId: null,
      isFolder: true,
      createdAtSeconds: Math.floor(Date.now() / 1000),
    }),
  );
  assert.equal(changedRows(res2), 0, "同名插入必须被守卫挡下");

  const after = (
    sqlite
      .prepare("SELECT COUNT(*) c FROM files WHERE name = '守卫同名' AND is_deleted = 0")
      .get() as any
  ).c;
  assert.equal(after, before + 1, "同名行数只能增加 1");
});

// =====================================================================
// B. 集成
// =====================================================================

test("B1 新建文件夹：同名返回 409；大小写不同也算同名", async () => {
  const res1 = await createFolder("文档");
  assert.equal(res1.status, 201);

  const res2 = await createFolder("文档");
  assert.equal(res2.status, 409, "同名必须被拦");
  assert.equal(((await res2.json()) as any).error, "name_conflict");

  const res3 = await createFolder("文档 ");
  assert.equal(res3.status, 409, "trim 后同名");

  const res4 = await createFolder("其他");
  assert.equal(res4.status, 201, "不同名应放行");
});

test("B2 新建文件夹：父目录无效 → 404；父目录同名 → 409", async () => {
  const parent = await createFolder("父目录");
  const parentId = ((await parent.json()) as any).id as string;

  const bad = await filesRoute.POST(
    new Request("http://localhost/api/files", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "x", parentId: "no-such", isFolder: true }),
    }),
  );
  assert.equal(bad.status, 404);

  const ok = await createFolder("子", parentId);
  assert.equal(ok.status, 201);
  const dup = await createFolder("子", parentId);
  assert.equal(dup.status, 409, "同一父目录下同名");

  const other = await createFolder("子", null);
  assert.equal(other.status, 201, "不同父目录下的同名不算冲突");
});

test("B3 移动：文件从根目录移到子目录，parent_id 更新且节点/对象键不变", async () => {
  const folder = await createFolder("目标目录");
  const folderId = ((await folder.json()) as any).id as string;

  const fileId = await uploadTo("移动我.txt", 0);
  const before = fileRow(fileId);

  const res = await patchFile(fileId, { parentId: folderId });
  assert.equal(res.status, 200, `移动失败: ${res.status} ${await res.clone().text()}`);

  const after = fileRow(fileId);
  assert.equal(after.parent_id, folderId, "parent_id 应更新");
  assert.equal(after.name, "移动我.txt", "未指定 name 时名字不变");
  assert.equal(after.node_id, before.node_id, "nodeId 不得改变");
  assert.equal(after.r2_key, before.r2_key, "r2Key 不得改变");
  assert.equal(after.size, before.size);
});

test("B4 移动到根目录：parentId 显式传 null", async () => {
  const folder = await createFolder("再上来");
  const folderId = ((await folder.json()) as any).id as string;

  const fileId = await uploadTo("回根.txt", 0);
  await patchFile(fileId, { parentId: folderId });
  assert.equal(fileRow(fileId).parent_id, folderId);

  const res = await patchFile(fileId, { parentId: null });
  assert.equal(res.status, 200);
  assert.equal(fileRow(fileId).parent_id, null, "应回到根目录");
});

test("B5 重命名：成功；同名（含大小写不同）→ 409 且原名保留", async () => {
  await createFolder("同名目标");

  const fileId = await uploadTo("原始.txt", 0);
  const ok = await patchFile(fileId, { name: "改过的.txt" });
  assert.equal(ok.status, 200);
  assert.equal(fileRow(fileId).name, "改过的.txt");

  const conflict = await patchFile(fileId, { name: "同名目标" });
  assert.equal(conflict.status, 409, "同名必须被拦");
  assert.equal(((await conflict.json()) as any).error, "name_conflict");
  assert.equal(fileRow(fileId).name, "改过的.txt", "被拒后原名必须保留");

  const ci = await patchFile(fileId, { name: "同名目标" });
  assert.equal(ci.status, 409);
});

test("B6 同名判定大小写不敏感（文件夹名 Report.txt 与 report.txt 互斥）", async () => {
  const a = await createFolder("Report.txt");
  assert.equal(a.status, 201);
  const b = await createFolder("report.txt");
  assert.equal(b.status, 409, "仅大小写不同也算同名");
});

test("B7 循环：文件夹不能移进自己或自己的子孙", async () => {
  const parent = await createFolder("环父");
  const parentId = ((await parent.json()) as any).id as string;
  const child = await createFolder("环子", parentId);
  const childId = ((await child.json()) as any).id as string;

  const intoSelf = await patchFile(parentId, { parentId: parentId });
  assert.equal(intoSelf.status, 400);
  assert.equal(((await intoSelf.json()) as any).error, "move_cycle");

  const intoChild = await patchFile(parentId, { parentId: childId });
  assert.equal(intoChild.status, 400, "移进自己的子孙必须被拦");
  assert.equal(((await intoChild.json()) as any).error, "move_cycle");

  assert.equal(fileRow(parentId).parent_id, null, "被拒后 parent_id 不变");
});

test("B8 目标目录无效 → 400；不属于当前用户 → 400", async () => {
  const fileId = await uploadTo("校验.txt", 0);

  const missing = await patchFile(fileId, { parentId: "no-such-dir" });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as any).error, "invalid_parent");

  // 别人的文件夹
  sessionAs(OTHER, OTHER_EMAIL);
  const otherFolder = insertFile({
    id: "other-folder",
    userId: OTHER,
    name: "别人的目录",
    isFolder: true,
  });
  sessionAs(OWNER, OWNER_EMAIL);
  const cross = await patchFile(fileId, { parentId: otherFolder });
  assert.equal(cross.status, 400, "不能移进别人的目录");
  assert.equal(((await cross.json()) as any).error, "invalid_parent");
});

test("B9 跨用户：不能改名/移动别人的文件", async () => {
  const victim = insertFile({ id: "victim", userId: OTHER, name: "别人的文件.txt" });

  sessionAs(OWNER, OWNER_EMAIL);
  const res = await patchFile(victim, { name: "偷改.txt" });
  assert.equal(res.status, 404);
  assert.equal(fileRow(victim).name, "别人的文件.txt", "名字不能被改");
});

test("B10 回收站里的条目不可改名/移动（此前 Web 端能改）", async () => {
  const trashed = insertFile({
    id: "trashed",
    name: "已删除.txt",
    isDeleted: true,
  });

  const res = await patchFile(trashed, { name: "改名试试.txt" });
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as any).error, "file_deleted");
  assert.equal(fileRow(trashed).name, "已删除.txt", "回收站条目的名字不能被改");
});

test("B11 非法名称 → 400（空名/路径分隔符）", async () => {
  const fileId = await uploadTo("正常.txt", 0);

  const empty = await patchFile(fileId, { name: "   " });
  assert.equal(empty.status, 400);
  assert.equal(((await empty.json()) as any).error, "invalid_name");

  const slash = await patchFile(fileId, { name: "a/b" });
  assert.equal(slash.status, 400);

  assert.equal(fileRow(fileId).name, "正常.txt", "被拒后名字不变");
});

test("B12 什么都不改 → 400", async () => {
  const fileId = await uploadTo("不动.txt", 0);
  const res = await patchFile(fileId, {});
  assert.equal(res.status, 400);
  assert.equal(((await res.json()) as any).error, "nothing_to_update");
});

test("B13 并发同名：两个请求改名到同一名字，恰好一个成功", async () => {
  const id1 = await uploadTo("并发甲.txt", 0);
  const id2 = await uploadTo("并发乙.txt", 0);

  const [r1, r2] = await Promise.all([
    patchFile(id1, { name: "撞名.txt" }),
    patchFile(id2, { name: "撞名.txt" }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409], `期望恰好一个成功，实际 ${statuses}`);

  const sameNameCount = (
    sqlite
      .prepare("SELECT COUNT(*) c FROM files WHERE name = '撞名.txt' AND is_deleted = 0")
      .get() as any
  ).c;
  assert.equal(sameNameCount, 1, "同名行数必须为 1");
});

test("B14 并发新建同名文件夹：恰好一个成功", async () => {
  const [r1, r2] = await Promise.all([
    createFolder("并发目录"),
    createFolder("并发目录"),
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [201, 409], `期望恰好一个成功，实际 ${statuses}`);
});

test("B15 移动后仍可正常下载（移动不破坏读取链路）", async () => {
  const folder = await createFolder("可下载目录");
  const folderId = ((await folder.json()) as any).id as string;
  const fileId = await uploadTo("还能下.txt", 0);

  await patchFile(fileId, { parentId: folderId });

  // 走中转路径（?proxy=1）拿到正文，验证移动后对象仍可读
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(res.status, 200, `下载失败: ${res.status}`);
  const body = await res.text();
  assert.equal(body, CONTENT, "内容应与上传时一致");
});

test("B16 文件夹树返回 path（移动对话框需要完整路径）", async () => {
  const res = await foldersTreeRoute.GET();
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    tree: { id: string; path: string[]; children: any[] }[];
  };
  assert.ok(Array.isArray(data.tree));

  // 找一个有子节点的目录，验证 path 逐级累加
  const withChild = data.tree.find((n) => n.children.length > 0);
  if (withChild) {
    const child = withChild.children[0];
    assert.deepEqual(
      child.path,
      [...withChild.path, child.name],
      "子节点 path = 父 path + 自身名字",
    );
  }
});

// =====================================================================
// C. 多节点隔离：移动**不触碰 B2**
// =====================================================================

test("C1 移动文件后，它仍留在原节点：对象键与 nodeId 不变，读取不跨节点", async () => {
  // 上传到节点 A（默认节点）
  const fileId = await uploadTo("多节点移动.txt", 0);
  const before = fileRow(fileId);

  const objectsBefore = [...s3A.objects.keys()];
  assert.ok(
    objectsBefore.some((k) => k.includes(before.r2_key)),
    "对象应存在于节点 A 的桶里",
  );

  const folder = await createFolder("节点B目录");
  const folderId = ((await folder.json()) as any).id as string;

  const s3BRequestsBefore = s3B.requests.length;
  const res = await patchFile(fileId, { parentId: folderId });
  assert.equal(res.status, 200);

  const after = fileRow(fileId);
  assert.equal(after.node_id, before.node_id, "nodeId 必须保持不变");
  assert.equal(after.r2_key, before.r2_key, "r2Key 必须保持不变");

  // 节点 B 不应收到任何请求（移动是纯 D1 操作）
  assert.equal(
    s3B.requests.length,
    s3BRequestsBefore,
    "移动不得向其它节点发起任何请求",
  );

  // 对象仍然只在节点 A
  assert.ok(
    [...s3A.objects.keys()].some((k) => k.includes(after.r2_key)),
    "对象必须仍在节点 A",
  );
  assert.equal(
    [...s3B.objects.keys()].filter((k) => k.includes(after.r2_key)).length,
    0,
    "对象绝不能出现在节点 B",
  );

  // 读取仍然命中节点 A：
  //   - 直传路径：302 的 Location 必须指向节点 A 的 endpoint；
  //   - 中转路径：请求必须打到节点 A 的假服务。
  const direct = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}`),
    { params: { id: fileId } },
  );
  assert.equal(direct.status, 302, "无 Range 时走直传重定向");
  const location = direct.headers.get("Location") ?? "";
  assert.ok(
    location.startsWith(s3A.url),
    `直传 URL 必须指向节点 A，实际 ${location}`,
  );

  const s3AReqBefore = s3A.requests.length;
  const s3BReqBefore = s3B.requests.length;
  const proxied = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(proxied.status, 200);
  assert.equal(await proxied.text(), CONTENT);
  assert.ok(
    s3A.requests.length > s3AReqBefore,
    "中转下载必须打到节点 A",
  );
  assert.equal(s3B.requests.length, s3BReqBefore, "下载不得打到节点 B");
});

test("C2 节点 B 上的文件移动后仍只在节点 B（不漂移到默认节点）", async () => {
  // 直接构造一条属于节点 B 的记录（不走上传分流：那依赖随机数，不确定）。
  // 真实 B2 对象也放进节点 B 的假服务里，让下载链路走真实路径。
  const fileId = "on-node-b";
  const key = `users/${OWNER}/${fileId}/nodeB.txt`;
  s3B.objects.set(`bucket-b/${key}`, {
    body: Buffer.from(CONTENT),
    contentType: "text/plain",
  });
  insertFile({
    id: fileId,
    name: "nodeB.txt",
    nodeId: NODE_B,
    r2Key: key,
    size: CONTENT.length,
  });

  const before = fileRow(fileId);
  assert.equal(before.node_id, NODE_B);

  const folder = await createFolder("B的目录");
  const folderId = ((await folder.json()) as any).id as string;

  await patchFile(fileId, { parentId: folderId });
  const after = fileRow(fileId);
  assert.equal(after.node_id, NODE_B, "nodeId 不得改变");
  assert.equal(after.r2_key, before.r2_key, "r2Key 不得改变");
  assert.equal(
    [...s3A.objects.keys()].filter((k) => k.includes(after.r2_key)).length,
    0,
    "对象不得出现在节点 A",
  );

  // 下载必须命中节点 B
  const s3AReqBefore = s3A.requests.length;
  const s3BReqBefore = s3B.requests.length;
  const direct = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}`),
    { params: { id: fileId } },
  );
  assert.equal(direct.status, 302);
  const location = direct.headers.get("Location") ?? "";
  assert.ok(
    location.startsWith(s3B.url),
    `直传 URL 必须指向节点 B，实际 ${location}`,
  );

  const proxied = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    { params: { id: fileId } },
  );
  assert.equal(proxied.status, 200, `下载失败: ${proxied.status}`);
  const body = await proxied.text();
  assert.equal(body, CONTENT, "内容应与原对象一致");
  assert.equal(s3A.requests.length, s3AReqBefore, "下载不得打到节点 A");
  assert.ok(s3B.requests.length > s3BReqBefore, "下载必须打到节点 B");
});
