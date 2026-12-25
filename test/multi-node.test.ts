/**
 * 多节点完整性端到端测试。
 *
 * 测试栈（全部为真实代码路径）：
 *   - 路由处理器：app/api/** 的真实 route handler
 *   - 数据库：drizzle + D1 驱动，底层是 node:sqlite（真实 SQL）
 *   - 存储：lib/storage.ts 的真实 S3 客户端（aws4fetch）
 *   - 存储节点：每个节点一个独立的本地假 S3 服务，桶空间彼此隔离
 *
 * 因此「文件是否落在正确的节点」是通过「对象到底出现在哪个节点的桶里」验证的，
 * 而不是靠读代码推断。
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startFakeS3, type FakeS3 } from "./helpers/fake-s3.ts";
import { makeD1Shim, applyMigrations } from "./helpers/d1.ts";

const USER_ID = "user-1";
const ADMIN_EMAIL = "cymcmx@outlook.com"; // lib/roles.ts 里的主管理员，权限全开
const USER_PASSWORD = "dav-password-123";

const state: { env: any } = { env: null };

// ---- 全局替身：Cloudflare 上下文与登录态 ----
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

// 真实路由处理器（必须在替身注册之后再 import）
const uploadRoute = await import("../app/api/upload/route.ts");
const downloadRoute = await import("../app/api/download/[id]/route.ts");
const previewRoute = await import("../app/api/preview/[id]/route.ts");
const thumbnailRoute = await import("../app/api/thumbnail/[id]/route.ts");
const trashRoute = await import("../app/api/trash/[id]/route.ts");
const shareDownloadRoute = await import("../app/api/s/[token]/download/route.ts");
const initRoute = await import("../app/api/upload/init/route.ts");
const partRoute = await import("../app/api/upload/part/route.ts");
const completeRoute = await import("../app/api/upload/complete/route.ts");
const nodesRoute = await import("../app/api/admin/nodes/route.ts");
const nodeRoute = await import("../app/api/admin/nodes/[id]/route.ts");
const openUploadRoute = await import("../app/api/open/upload/route.ts");
const folderDownloadRoute = await import("../app/api/download/folder/[id]/route.ts");
const { handleWebDAV } = await import("../lib/webdav/handler.ts");
const { hashPassword } = await import("../lib/crypto.ts");
const { unzipSync } = await import("fflate");

let sqlite: DatabaseSync;
let s3A: FakeS3;
let s3B: FakeS3;
let legacy: FakeS3;

const NODE_A = "node-a";
const NODE_B = "node-b";

/** 固定节点选择：策略层用 crypto.getRandomValues 在多个启用节点里挑一个。 */
async function withRandomIndex<T>(idx: number, fn: () => Promise<T>): Promise<T> {
  const original = globalThis.crypto.getRandomValues;
  (globalThis.crypto as any).getRandomValues = (arr: any) => {
    if (arr instanceof Uint32Array && arr.length === 1) {
      arr[0] = idx;
      return arr;
    }
    return original.call(globalThis.crypto, arr);
  };
  try {
    return await fn();
  } finally {
    (globalThis.crypto as any).getRandomValues = original;
  }
}

function fileRows() {
  return sqlite
    .prepare("SELECT id, name, node_id, r2_key, thumbnail_key, is_deleted FROM files")
    .all() as any[];
}

function nodeRows() {
  return sqlite.prepare("SELECT id, is_active FROM storage_nodes").all() as any[];
}

function objectKeys(s3: FakeS3) {
  return [...s3.objects.keys()];
}

before(async () => {
  sqlite = new DatabaseSync(":memory:");
  const here = path.dirname(fileURLToPath(import.meta.url));
  applyMigrations(sqlite, path.join(here, "..", "drizzle", "migrations"));

  s3A = await startFakeS3("A");
  s3B = await startFakeS3("B");
  legacy = await startFakeS3("legacy");

  const passwordHash = await hashPassword(USER_PASSWORD);
  sqlite
    .prepare(
      `INSERT INTO users (id, name, email, password_hash, role, is_banned, quota_bytes, permissions, api_token)
       VALUES (?, ?, ?, ?, 'admin', 0, ?, '[]', ?)`,
    )
    .run(USER_ID, "测试用户", ADMIN_EMAIL, passwordHash, 1024 * 1024 * 1024, "sk_test_token");

  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES (?, ?, ?, 'us-west-004', ?, ?, ?, 1)`,
    )
    .run(NODE_A, "节点A", s3A.url, "ak-a", "sk-a", "bucket-a");
  sqlite
    .prepare(
      `INSERT INTO storage_nodes (id, name, endpoint, region, access_key, secret_key, bucket_name, is_active)
       VALUES (?, ?, ?, 'us-west-004', ?, ?, ?, 1)`,
    )
    .run(NODE_B, "节点B", s3B.url, "ak-b", "sk-b", "bucket-b");

  state.env = {
    DB: makeD1Shim(sqlite),
    AUTH_SECRET: "test-secret",
    // 环境变量兜底桶：只用于历史数据（node_id 为空）
    B2_ENDPOINT: legacy.url,
    B2_REGION: "us-west-004",
    B2_ACCESS_KEY_ID: "legacy-ak",
    B2_SECRET_ACCESS_KEY: "legacy-sk",
    B2_BUCKET_NAME: "legacy-bucket",
  };
});

after(async () => {
  await s3A?.close();
  await s3B?.close();
  await legacy?.close();
  sqlite?.close();
});

function uploadRequest(name: string, content: string) {
  return new Request("http://localhost/api/upload?name=" + encodeURIComponent(name), {
    method: "PUT",
    body: content,
    headers: {
      "content-type": "text/plain",
      "content-length": String(Buffer.byteLength(content)),
    },
  });
}

async function uploadTo(index: number, name: string, content: string) {
  const res = await withRandomIndex(index, () =>
    uploadRoute.PUT(uploadRequest(name, content)),
  );
  assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

/** 上传到指定文件夹（用于跨节点文件夹 ZIP 测试），返回文件 id */
async function uploadToFolder(
  index: number,
  name: string,
  content: string,
  parentId: string,
) {
  const res = await withRandomIndex(index, () =>
    uploadRoute.PUT(
      new Request(
        `http://localhost/api/upload?name=${encodeURIComponent(name)}&parentId=${parentId}`,
        {
          method: "PUT",
          body: content,
          headers: {
            "content-type": "text/plain",
            "content-length": String(Buffer.byteLength(content)),
          },
        },
      ),
    ),
  );
  assert.equal(res.status, 201, `上传失败: ${res.status} ${await res.clone().text()}`);
  const body = (await res.json()) as { id: string };
  return body.id;
}

test("两个启用节点：上传分别落到各自的桶，且互不串桶", async () => {
  const idA = await uploadTo(0, "a.txt", "content-A");
  const idB = await uploadTo(1, "b.txt", "content-B");

  const rows = fileRows();
  const rowA = rows.find((r) => r.id === idA)!;
  const rowB = rows.find((r) => r.id === idB)!;

  assert.equal(rowA.node_id, NODE_A, "第一个文件应归属节点A");
  assert.equal(rowB.node_id, NODE_B, "第二个文件应归属节点B");

  // 对象必须真的在对应节点的桶里
  assert.ok(
    objectKeys(s3A).some((k) => k.startsWith("bucket-a/") && k.includes(rowA.r2_key)),
    `节点A 的桶里应存在 ${rowA.r2_key}，实际: ${objectKeys(s3A).join(", ")}`,
  );
  assert.ok(
    objectKeys(s3B).some((k) => k.startsWith("bucket-b/") && k.includes(rowB.r2_key)),
    `节点B 的桶里应存在 ${rowB.r2_key}`,
  );
  // 绝不能出现交叉
  assert.ok(!objectKeys(s3A).some((k) => k.includes(rowB.r2_key)), "节点A 的桶里不应有 B 的对象");
  assert.ok(!objectKeys(s3B).some((k) => k.includes(rowA.r2_key)), "节点B 的桶里不应有 A 的对象");
  assert.ok(!objectKeys(legacy).length, "有节点时不应写入环境变量兜底桶");
});

test("直传路径同样按 nodeId 定位节点：302 的签名 URL 指向文件所属节点", async () => {
  // 不带 Range 时走直传（302 + 预签名 URL）。直传也必须落到
  // 文件自己的节点上，绝不能签出指向别的桶 / 别的节点的 URL。
  const idA = await uploadTo(0, "direct-node.txt", "direct-body");
  const row = fileRows().find((r) => r.id === idA)!;
  assert.equal(row.node_id, NODE_A, "文件应归属节点A");

  const beforeB = s3B.requests.length;
  const beforeLegacy = legacy.requests.length;

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}`),
    { params: { id: idA } },
  );

  assert.equal(res.status, 302, "不带 Range 应走直传");
  const location = res.headers.get("location")!;
  assert.ok(
    location.startsWith(s3A.url),
    `签名 URL 必须指向文件所属节点A，实际: ${location.slice(0, 80)}`,
  );
  assert.ok(location.includes(row.r2_key), "签名 URL 必须指向该对象");
  assert.ok(!location.includes("sk-a"), "签名 URL 不得包含 secret key");

  assert.equal(s3B.requests.length, beforeB, "别的节点不应收到请求");
  assert.equal(legacy.requests.length, beforeLegacy, "兜底桶不应收到请求");
});

test("切换节点状态后，已上传文件仍从原节点下载（不随节点变化漂移）", async () => {
  const idA = await uploadTo(0, "keep.txt", "keep-me");
  const row = fileRows().find((r) => r.id === idA)!;

  // 停用节点A（另一节点仍启用）
  const toggle = await nodeRoute.POST(
    new Request(`http://localhost/api/admin/nodes/${NODE_A}`, {
      method: "POST",
      body: JSON.stringify({ isActive: false }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: NODE_A } },
  );
  assert.equal(toggle.status, 200);

  const before = s3B.requests.length;
  // proxy=1：走 Worker 中转模式，让断言聚焦「数据来自哪个节点」，
  // 而不是下载的传输方式（直传/中转由下载专项测试覆盖）。
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}?proxy=1`),
    {
      params: { id: idA },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "keep-me");

  // 节点B 不应收到这次读取
  const touchedB = s3B.requests.slice(before).filter((r) => r.key.includes(row.r2_key));
  assert.equal(touchedB.length, 0, "停用/切换节点不应把旧文件读去别的节点");

  // 恢复启用
  await nodeRoute.POST(
    new Request(`http://localhost/api/admin/nodes/${NODE_A}`, {
      method: "POST",
      body: JSON.stringify({ isActive: true }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: NODE_A } },
  );
});

test("预览与缩略图使用文件所属节点", async () => {
  const id = await uploadTo(1, "preview.txt", "preview-body");
  const row = fileRows().find((r) => r.id === id)!;

  // 预览
  const pv = await previewRoute.GET(new Request(`http://localhost/api/preview/${id}`), {
    params: { id },
  });
  assert.equal(pv!.status, 200);
  assert.equal(await pv!.text(), "preview-body");

  // 缩略图写入：必须与主文件同节点
  const thumbBody = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const put = await thumbnailRoute.PUT(
    new Request(`http://localhost/api/thumbnail/${id}`, {
      method: "PUT",
      body: thumbBody,
      headers: { "content-length": String(thumbBody.length) },
    }),
    { params: { id } },
  );
  assert.equal(put.status, 200);

  const updated = fileRows().find((r) => r.id === id)!;
  assert.ok(updated.thumbnail_key, "缩略图 key 应落库");
  assert.ok(
    objectKeys(s3B).some((k) => k.includes(updated.thumbnail_key)),
    "缩略图应与主文件同桶",
  );
  assert.ok(!objectKeys(s3A).some((k) => k.includes(updated.thumbnail_key)), "缩略图不应写去别的桶");

  const get = await thumbnailRoute.GET(new Request(`http://localhost/api/thumbnail/${id}`), {
    params: { id },
  });
  assert.equal(get.status, 200);
});

test("分享下载定位到文件所属节点", async () => {
  const id = await uploadTo(0, "share.txt", "share-body");
  const row = fileRows().find((r) => r.id === id)!;
  const token = "share-token-1";
  sqlite
    .prepare(
      `INSERT INTO shares (id, file_id, user_id, token, password, expires_at, download_count, created_at)
       VALUES ('share-1', ?, ?, ?, NULL, NULL, 0, ?)`,
    )
    .run(id, USER_ID, token, Math.floor(Date.now() / 1000));

  const res = await shareDownloadRoute.GET(new Request(`http://localhost/s/${token}/download`), {
    params: { token },
  });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "share-body");
  assert.ok(objectKeys(s3A).some((k) => k.includes(row.r2_key)));
});

test("彻底删除只删除所属节点上的对象", async () => {
  const id = await uploadTo(1, "del.txt", "delete-me");
  const row = fileRows().find((r) => r.id === id)!;
  assert.ok(objectKeys(s3B).some((k) => k.includes(row.r2_key)));

  // 软删除 → 彻底删除
  const filesRoute = await import("../app/api/files/[id]/route.ts");
  const soft = await filesRoute.DELETE(new Request(`http://localhost/api/files/${id}`), {
    params: { id },
  });
  assert.equal(soft.status, 200);

  const hard = await trashRoute.DELETE(new Request(`http://localhost/api/trash/${id}`), {
    params: { id },
  });
  assert.equal(hard.status, 200);

  assert.ok(
    !objectKeys(s3B).some((k) => k.includes(row.r2_key)),
    "彻底删除应把对象从所属节点删掉",
  );
  assert.ok(!objectKeys(s3A).some((k) => k.includes(row.r2_key)), "不应误删其它节点的对象");
});

test("Multipart Upload 全流程始终使用初始化时选定的节点", async () => {
  const initRes = await withRandomIndex(1, () =>
    initRoute.POST(
      new Request("http://localhost/api/upload/init", {
        method: "POST",
        body: JSON.stringify({ filename: "big.bin", mime: "application/octet-stream", size: 12 }),
        headers: { "content-type": "application/json" },
      }),
    ),
  );
  assert.equal(initRes.status, 201);
  const initBody = (await initRes.json()) as {
    uploadId: string;
    key: string;
    fileId: string;
  };

  const sess = sqlite
    .prepare("SELECT node_id, key FROM upload_sessions WHERE upload_id = ?")
    .get(initBody.uploadId) as any;
  assert.equal(sess.node_id, NODE_B, "分片会话必须记录初始化时选中的节点");

  const partBody = Buffer.from("hello-part1");
  const partRes = await partRoute.PUT(
    new Request(
      `http://localhost/api/upload/part?key=${encodeURIComponent(initBody.key)}&uploadId=${encodeURIComponent(initBody.uploadId)}&partNumber=1`,
      {
        method: "PUT",
        body: partBody,
        headers: { "content-length": String(partBody.length) },
      },
    ),
  );
  assert.equal(partRes.status, 200);
  const partInfo = (await partRes.json()) as { etag: string };

  const completeRes = await completeRoute.POST(
    new Request("http://localhost/api/upload/complete", {
      method: "POST",
      body: JSON.stringify({
        key: initBody.key,
        uploadId: initBody.uploadId,
        parts: [{ PartNumber: 1, ETag: partInfo.etag }],
        filename: "big.bin",
        mime: "application/octet-stream",
        size: partBody.length,
      }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(completeRes.status, 201);

  const file = fileRows().find((r) => r.id === initBody.fileId)!;
  assert.equal(file.node_id, NODE_B, "落库文件的 nodeId 必须等于会话节点");
  assert.ok(
    objectKeys(s3B).some((k) => k.includes(initBody.key)),
    "分片合并结果应在节点B的桶里",
  );
  assert.ok(!objectKeys(s3A).some((k) => k.includes(initBody.key)), "分片不应落到节点A");
});

test("WebDAV 读写使用文件所属节点", async () => {
  const auth = "Basic " + Buffer.from(`${ADMIN_EMAIL}:${USER_PASSWORD}`).toString("base64");

  // 通过 WebDAV 上传：默认落到启用节点
  const putRes = await handleWebDAV(
    new Request("http://localhost/api/webdav/dav.txt", {
      method: "PUT",
      body: "dav-content",
      headers: {
        authorization: auth,
        "content-length": String(Buffer.byteLength("dav-content")),
      },
    }),
    state.env,
  );
  assert.equal(putRes.status, 201);

  const davRow = fileRows().find((r) => r.name === "dav.txt")!;
  assert.ok(davRow.node_id, "WebDAV 新建文件必须记录 nodeId");
  const davNode = davRow.node_id === NODE_A ? s3A : s3B;
  assert.ok(objectKeys(davNode).some((k) => k.includes(davRow.r2_key)));

  // WebDAV 读取：必须回到同一个节点
  const before = s3B.requests.length;
  const getRes = await handleWebDAV(
    new Request("http://localhost/api/webdav/dav.txt", {
      method: "GET",
      headers: { authorization: auth },
    }),
    state.env,
  );
  assert.equal(getRes.status, 200);
  assert.equal(await getRes.text(), "dav-content");
  const other = davRow.node_id === NODE_A ? s3B : s3A;
  assert.equal(
    other.requests.slice(before).filter((r) => r.key.includes(davRow.r2_key)).length,
    0,
    "WebDAV 读取不应打到其它节点",
  );

  // WebDAV 覆盖写：必须留在原节点
  const overRes = await handleWebDAV(
    new Request("http://localhost/api/webdav/dav.txt", {
      method: "PUT",
      body: "dav-updated",
      headers: {
        authorization: auth,
        "content-length": String(Buffer.byteLength("dav-updated")),
      },
    }),
    state.env,
  );
  assert.equal(overRes.status, 204);
  const after = fileRows().find((r) => r.id === davRow.id)!;
  assert.equal(after.node_id, davRow.node_id, "覆盖写不得改变文件所属节点");
});

test("开放 API 上传同样记录 nodeId", async () => {
  const res = await openUploadRoute.PUT(
    new Request("http://localhost/api/open/upload?name=open.txt", {
      method: "PUT",
      body: "open-body",
      headers: {
        authorization: "Bearer sk_test_token",
        "content-length": String(Buffer.byteLength("open-body")),
      },
    }),
  );
  assert.equal(res.status, 201);
  const body = (await res.json()) as { id: string };
  const row = fileRows().find((r) => r.id === body.id)!;
  assert.ok(row.node_id, "开放 API 上传必须记录 nodeId");
});

test("nodeId 指向不存在的节点：明确报错，绝不静默回退到环境变量兜底桶", async () => {
  const id = await uploadTo(0, "ghost.txt", "ghost-body");
  const row = fileRows().find((r) => r.id === id)!;
  // 模拟「节点被删掉但文件记录还在」的悬挂引用
  sqlite.prepare("UPDATE files SET node_id = 'ghost-node' WHERE id = ?").run(id);

  const beforeLegacy = legacy.requests.length;
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    {
      params: { id },
    },
  );
  assert.equal(res.status, 424, "应返回 424 Failed Dependency");
  const body = (await res.json()) as { error: string; nodeId: string };
  assert.equal(body.error, "storage_node_missing");
  assert.equal(body.nodeId, "ghost-node");
  assert.equal(
    legacy.requests.length,
    beforeLegacy,
    "节点缺失时不得去环境变量兜底桶取数据",
  );

  // 预览同样明确报错
  const pv = await previewRoute.GET(new Request(`http://localhost/api/preview/${id}`), {
    params: { id },
  });
  assert.equal(pv!.status, 424);
});

test("全部节点停用：新写入明确失败，既有文件仍可读", async () => {
  const id = await uploadTo(0, "before-disable.txt", "still-readable");
  const row = fileRows().find((r) => r.id === id)!;

  for (const nodeId of [NODE_A, NODE_B]) {
    await nodeRoute.POST(
      new Request(`http://localhost/api/admin/nodes/${nodeId}`, {
        method: "POST",
        body: JSON.stringify({ isActive: false }),
        headers: { "content-type": "application/json" },
      }),
      { params: { id: nodeId } },
    );
  }

  // 新上传被拒绝
  const uploadRes = await uploadRoute.PUT(uploadRequest("nope.txt", "nope"));
  assert.equal(uploadRes.status, 503);
  assert.equal(((await uploadRes.json()) as { error: string }).error, "storage_no_active_node");

  // 既有文件仍能下载（停用只影响新上传）
  const dl = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${id}?proxy=1`),
    {
      params: { id },
    },
  );
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), "still-readable");

  for (const nodeId of [NODE_A, NODE_B]) {
    await nodeRoute.POST(
      new Request(`http://localhost/api/admin/nodes/${nodeId}`, {
        method: "POST",
        body: JSON.stringify({ isActive: true }),
        headers: { "content-type": "application/json" },
      }),
      { params: { id: nodeId } },
    );
  }
});

test("历史数据（node_id 为空）仍走环境变量兜底桶", async () => {
  const fileId = "legacy-file-1";
  const legacyKey = "users/legacy/legacy-file-1/old.txt";
  sqlite
    .prepare(
      `INSERT INTO files (id, parent_id, user_id, name, is_folder, size, mime, r2_key, node_id, is_locked, is_deleted, created_at, updated_at)
       VALUES (?, NULL, ?, 'old.txt', 0, 4, 'text/plain', ?, NULL, 0, 0, ?, ?)`,
    )
    .run(fileId, USER_ID, legacyKey, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000));
  legacy.objects.set(`legacy-bucket/${legacyKey}`, {
    body: Buffer.from("old!"),
    contentType: "text/plain",
  });

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${fileId}?proxy=1`),
    {
      params: { id: fileId },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "old!");
});

test("删除仍被文件引用的节点：被拒绝", async () => {
  const id = await uploadTo(0, "keep-node.txt", "keep-node");
  const res = await nodeRoute.DELETE(new Request(`http://localhost/api/admin/nodes/${NODE_A}`), {
    params: { id: NODE_A },
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string; files: number };
  assert.equal(body.error, "node_in_use");
  assert.ok(body.files > 0);
  assert.ok(nodeRows().some((r) => r.id === NODE_A), "节点不应被删除");
  void id;
});

test("修改仍被文件引用的节点的桶：被拒绝（避免历史文件指向别的桶）", async () => {
  const res = await nodeRoute.PUT(
    new Request(`http://localhost/api/admin/nodes/${NODE_A}`, {
      method: "PUT",
      body: JSON.stringify({ bucketName: "another-bucket" }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: NODE_A } },
  );
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, "node_location_locked");

  // 改名字 / 改密钥是允许的
  const ok = await nodeRoute.PUT(
    new Request(`http://localhost/api/admin/nodes/${NODE_A}`, {
      method: "PUT",
      body: JSON.stringify({ name: "节点A-改名", accessKey: "ak-a2", secretKey: "sk-a2" }),
      headers: { "content-type": "application/json" },
    }),
    { params: { id: NODE_A } },
  );
  assert.equal(ok.status, 200);
});

test("节点列表接口不回传密钥明文", async () => {
  const res = await nodesRoute.GET();
  assert.equal(res.status, 200);
  const body = (await res.json()) as { nodes: { secretKey?: string; accessKeyMasked: string }[] };
  for (const n of body.nodes) {
    assert.equal(n.secretKey, undefined, "不得回传 secretKey");
    assert.ok(n.accessKeyMasked.includes("****"), "accessKey 必须脱敏");
  }
});

test("秒传：源文件节点仍存在时复用其 nodeId；节点已不存在时放弃秒传", async () => {
  const checkRoute = await import("../app/api/upload/check/route.ts");
  const hash = "a".repeat(64);

  // 正常秒传：源文件在节点A 上
  const srcId = await uploadTo(0, "dedupe-src.txt", "dedupe-body");
  const src = fileRows().find((r) => r.id === srcId)!;
  sqlite.prepare("UPDATE files SET hash = ? WHERE id = ?").run(hash, srcId);

  const okRes = await checkRoute.POST(
    new Request("http://localhost/api/upload/check", {
      method: "POST",
      body: JSON.stringify({ hash, name: "dedupe-copy.txt", size: 11, parentId: null }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { exists: boolean; id?: string };
  assert.equal(okBody.exists, true, "源节点有效时应命中秒传");

  const copied = fileRows().find((r) => r.id === okBody.id)!;
  assert.equal(copied.node_id, src.node_id, "秒传记录必须沿用源文件的 nodeId");

  // 源文件节点已不存在：放弃秒传，避免生成悬空 nodeId
  sqlite
    .prepare("UPDATE files SET node_id = 'ghost-node' WHERE id = ?")
    .run(srcId);
  const ghostRes = await checkRoute.POST(
    new Request("http://localhost/api/upload/check", {
      method: "POST",
      body: JSON.stringify({ hash, name: "dedupe-ghost.txt", size: 11, parentId: null }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(ghostRes.status, 200);
  assert.equal(((await ghostRes.json()) as { exists: boolean }).exists, false);
});

// ---------------------------------------------------------------------------
// 上游错误映射 × 多节点隔离
//
// 要锁死两件事：
// 1. 错误分类发生在**文件所属节点**上：节点 B 被拒时，节点 A 的文件照常下载；
// 2. 绝不跨节点取数：节点 B 的文件只向节点 B 发请求，不去碰节点 A / 兜底桶。
// ---------------------------------------------------------------------------

const CAP_EXCEEDED_XML =
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code>` +
  `<Message>Cannot download file, download bandwidth or transaction (Class B) cap exceeded. ` +
  `See the Caps & Alerts page to increase your cap.</Message></Error>`;

test("上游故障按节点隔离：B 节点配额触顶只影响 B 的文件，A 的文件照常下载", async () => {
  const idA = await uploadTo(0, "iso-a.txt", "body-A");
  const idB = await uploadTo(1, "iso-b.txt", "body-B");

  const beforeA = s3A.requests.length;
  const beforeLegacy = legacy.requests.length;

  // 只让节点 B 拒绝读取
  s3B.failGet = { status: 403, body: CAP_EXCEEDED_XML };
  try {
    const resB = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${idB}?proxy=1`),
      { params: { id: idB } },
    );
    assert.equal(resB.status, 503, "B 的文件应报上游拒绝（可重试），不是 404");
    const bodyB = (await resB.json()) as { error: string; reason: string };
    assert.equal(bodyB.error, "upstream_denied");
    assert.equal(bodyB.reason, "quota_cap_exceeded");

    // 隔离性：读取 B 的文件期间，不得向节点 A / 兜底桶发任何请求
    assert.ok(s3B.requests.length > 0, "应向节点 B 发起读取");
    assert.equal(
      s3A.requests.length - beforeA,
      0,
      "读取 B 的文件不得向节点 A 发请求",
    );
    assert.equal(
      legacy.requests.length - beforeLegacy,
      0,
      "读取 B 的文件不得落到环境变量兜底桶",
    );

    // 节点 A 的文件完全不受影响
    const resA = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${idA}?proxy=1`),
      { params: { id: idA } },
    );
    assert.equal(resA.status, 200, "A 的文件必须照常下载");
    assert.equal(await resA.text(), "body-A");
  } finally {
    s3B.failGet = null;
  }
});

test("跨节点文件夹 ZIP：两个节点的文件都在包里且内容正确", async () => {
  const folderId = `folder-zip-${Date.now()}`;
  const now = Math.floor(Date.now() / 1000);
  sqlite
    .prepare(
      `INSERT INTO files (id, parent_id, user_id, name, is_folder, size, mime, r2_key, node_id, is_locked, is_deleted, created_at, updated_at)
       VALUES (?, NULL, ?, 'zipdir', 1, 0, NULL, NULL, NULL, 0, 0, ?, ?)`,
    )
    .run(folderId, USER_ID, now, now);

  // 两个节点各放一个文件到同一个文件夹
  const idA = await uploadToFolder(0, "za.txt", "zip-A", folderId);
  const idB = await uploadToFolder(1, "zb.txt", "zip-B", folderId);

  const rows = fileRows();
  assert.equal(rows.find((r) => r.id === idA)!.node_id, NODE_A);
  assert.equal(rows.find((r) => r.id === idB)!.node_id, NODE_B);

  const res = await folderDownloadRoute.GET(
    new Request(`http://localhost/api/download/folder/${folderId}`),
    { params: { id: folderId } },
  );
  assert.equal(res.status, 200);

  const buf = new Uint8Array(await res.arrayBuffer());
  const entries = unzipSync(buf);
  const names = Object.keys(entries).map((n) => n.replace(/^zipdir\//, ""));
  assert.ok(names.includes("za.txt"), `包里应包含 za.txt，实际: ${names.join(", ")}`);
  assert.ok(names.includes("zb.txt"), `包里应包含 zb.txt，实际: ${names.join(", ")}`);
  assert.equal(
    new TextDecoder().decode(entries["zipdir/za.txt"]),
    "zip-A",
    "za.txt 内容应来自节点 A",
  );
  assert.equal(
    new TextDecoder().decode(entries["zipdir/zb.txt"]),
    "zip-B",
    "zb.txt 内容应来自节点 B",
  );
});

test("跨节点文件夹 ZIP：某节点上游 403 时整包失败，不静默产出空文件", async () => {
  const folderId = `folder-zip-fail-${Date.now()}`;
  const now = Math.floor(Date.now() / 1000);
  sqlite
    .prepare(
      `INSERT INTO files (id, parent_id, user_id, name, is_folder, size, mime, r2_key, node_id, is_locked, is_deleted, created_at, updated_at)
       VALUES (?, NULL, ?, 'zipfail', 1, 0, NULL, NULL, NULL, 0, 0, ?, ?)`,
    )
    .run(folderId, USER_ID, now, now);

  await uploadToFolder(0, "ok.txt", "ok-body", folderId);
  const idB = await uploadToFolder(1, "bad.txt", "bad-body", folderId);
  assert.ok(idB, "第二个文件应上传成功");

  // 只让节点 B 拒绝读取
  s3B.failGet = { status: 403, body: CAP_EXCEEDED_XML };
  try {
    const res = await folderDownloadRoute.GET(
      new Request(`http://localhost/api/download/folder/${folderId}`),
      { params: { id: folderId } },
    );
    assert.equal(res.status, 200, "响应头先发出，真正的失败发生在流里");

    // 读取流应当失败（而不是给出一个内容全空、看起来正常的 zip）
    let failed = false;
    try {
      const buf = new Uint8Array(await res.arrayBuffer());
      // 若某些情况下没有抛错，至少不允许出现「空条目」
      const entries = unzipSync(buf);
      const bad = entries["zipfail/bad.txt"];
      assert.ok(
        !bad || bad.length > 0,
        "配额失败的文件不得被静默写成 0 字节空条目",
      );
    } catch {
      failed = true;
    }
    assert.ok(failed, "上游 403 时整包应当失败（流中断），而不是静默产出空文件");
  } finally {
    s3B.failGet = null;
  }
});

// ---------------------------------------------------------------------------
// 版本一致性（ETag / If-Range）× 多节点隔离
//
// 用户的要求是「多节点要没有 BUG」。版本校验最容易在这里出事：
// ETag 是**每个节点各自**的版本标识，一旦读取时拿错节点 / 拿错桶，
// 就会出现「拿 A 的 ETag 去校验 B 的文件」这种静默放行，
// 或者「本来该 412 却返回了 206」，客户端把两个版本拼在一起。
//
// 这里锁死三件事：
// 1. ETag 必须来自**文件所属节点**，请求也只打到那个节点；
// 2. 对象在所属节点上被覆盖后，旧 ETag 的续传必须 412；
// 3. 别的节点的 ETag 不能用来续传本节点的文件（跨节点绝不混淆）。
// ---------------------------------------------------------------------------

/** 取某个节点上属于某文件的真实对象 key（bucket/key） */
function objectKeyOn(s3: FakeS3, r2Key: string) {
  const hit = objectKeys(s3).find((k) => k.endsWith(r2Key));
  assert.ok(hit, `对象应存在于该节点的桶里: ${r2Key}`);
  return hit;
}

test("ETag 来自文件所属节点，且读取不跨节点", async () => {
  const idA = await uploadTo(0, "etag-a.txt", "etag-body-A");
  const row = fileRows().find((r) => r.id === idA)!;
  assert.equal(row.node_id, NODE_A);

  const beforeB = s3B.requests.length;
  const beforeLegacy = legacy.requests.length;

  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}?proxy=1`),
    { params: { id: idA } },
  );
  assert.equal(res.status, 200);

  const etag = res.headers.get("etag");
  assert.ok(etag, "下载响应必须透传上游 ETag");
  await res.text();

  // 节点 A 上的对象 ETag 必须等于该对象内容的 MD5
  const obj = s3A.objects.get(objectKeyOn(s3A, row.r2_key))!;
  const expected = `"${crypto.createHash("md5").update(obj.body).digest("hex")}"`;
  assert.equal(etag, expected, "ETag 必须来自文件所属节点的那个对象");

  assert.equal(s3B.requests.length - beforeB, 0, "读取 A 的文件不得向节点 B 发请求");
  assert.equal(legacy.requests.length - beforeLegacy, 0, "不得落到环境变量兜底桶");
});

test("对象在所属节点被覆盖：ETag 变化后旧 ETag 的续传必须 412", async () => {
  const idA = await uploadTo(0, "overwrite.txt", "version-one");
  const row = fileRows().find((r) => r.id === idA)!;
  assert.equal(row.node_id, NODE_A);

  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}?proxy=1`),
    { params: { id: idA } },
  );
  const etag1 = first.headers.get("etag")!;
  assert.ok(etag1);
  await first.arrayBuffer();

  // 同一个 key 上被覆盖成另一个版本（真实 B2 的 ETag 是内容 MD5，会变）
  const objKey = objectKeyOn(s3A, row.r2_key);
  s3A.objects.set(objKey, {
    body: Buffer.from("version-two-is-longer"),
    contentType: "text/plain",
  });

  const beforeB = s3B.requests.length;
  const second = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}?proxy=1`, {
      headers: { range: "bytes=0-9", "if-range": etag1 },
    }),
    { params: { id: idA } },
  );

  assert.equal(second.status, 412, "对象已被覆盖，旧 ETag 的续传必须被拒");
  assert.equal(await second.text(), "", "412 不得回传内容，否则会拼出损坏文件");
  assert.equal(s3B.requests.length - beforeB, 0, "不得跨节点读取");
});

test("跨节点的 ETag 不能用来续传：必须 412，且只打到文件所属节点", async () => {
  const idA = await uploadTo(0, "cross-a.txt", "cross-body-A");
  const idB = await uploadTo(1, "cross-b.txt", "cross-body-B");
  const rowA = fileRows().find((r) => r.id === idA)!;
  assert.equal(rowA.node_id, NODE_A);
  assert.equal(fileRows().find((r) => r.id === idB)!.node_id, NODE_B);

  // 拿到节点 B 的 ETag
  const resB = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idB}?proxy=1`),
    { params: { id: idB } },
  );
  const etagB = resB.headers.get("etag")!;
  assert.ok(etagB);
  await resB.arrayBuffer();

  const beforeA = s3A.requests.length;
  const beforeB = s3B.requests.length;

  // 拿 B 的 ETag 去续传 A 的文件：必然不匹配
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idA}?proxy=1`, {
      headers: { range: "bytes=0-3", "if-range": etagB },
    }),
    { params: { id: idA } },
  );
  assert.equal(res.status, 412, "别的节点的 ETag 绝不能放行");
  assert.equal(await res.text(), "");

  const hitA = s3A.requests.slice(beforeA).filter((r) => r.key.includes(rowA.r2_key));
  assert.ok(hitA.length > 0, "必须向节点 A 发起读取");
  assert.equal(s3B.requests.length - beforeB, 0, "读取 A 的文件不得向节点 B 发请求");
});

test("多节点续传：分段只从所属节点取，拼接结果与原文件逐字节一致", async () => {
  const bodyA = "A".repeat(50);
  const bodyB = "B".repeat(50);

  for (const [index, body] of [
    [0, bodyA],
    [1, bodyB],
  ] as const) {
    const id = await uploadTo(index, `resume-${index}.txt`, body);
    const row = fileRows().find((r) => r.id === id)!;
    const owner = row.node_id === NODE_A ? s3A : s3B;
    const other = row.node_id === NODE_A ? s3B : s3A;

    const beforeOwner = owner.requests.length;
    const beforeOther = other.requests.length;

    const head = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=0-24" },
      }),
      { params: { id } },
    );
    assert.equal(head.status, 206);
    const etag = head.headers.get("etag")!;
    assert.ok(etag, "分段响应也要带 ETag");
    const headBuf = Buffer.from(await head.arrayBuffer());

    // 带 If-Range 续传：版本一致时必须放行
    const tail = await downloadRoute.GET(
      new Request(`http://localhost/api/download/${id}?proxy=1`, {
        headers: { range: "bytes=25-49", "if-range": etag },
      }),
      { params: { id } },
    );
    assert.equal(tail.status, 206, "同一节点的同一版本必须放行续传");
    const tailBuf = Buffer.from(await tail.arrayBuffer());

    assert.equal(
      Buffer.concat([headBuf, tailBuf]).toString("utf8"),
      body,
      "拼接结果必须与原文件一致",
    );

    assert.ok(
      owner.requests.slice(beforeOwner).some((r) => r.key.includes(row.r2_key)),
      "分段必须打到文件所属节点",
    );
    assert.equal(
      other.requests.slice(beforeOther).filter((r) => r.key.includes(row.r2_key)).length,
      0,
      "分段不得打到别的节点",
    );
  }
});

test("WebDAV：ETag 来自文件所属节点，跨节点的 ETag 不能用来续传", async () => {
  const auth = "Basic " + Buffer.from(`${ADMIN_EMAIL}:${USER_PASSWORD}`).toString("base64");

  const idA = await uploadTo(0, "dav-etag.txt", "dav-etag-body");
  const row = fileRows().find((r) => r.id === idA)!;
  assert.equal(row.node_id, NODE_A);

  const beforeB = s3B.requests.length;
  const res = await handleWebDAV(
    new Request("http://localhost/api/webdav/dav-etag.txt", {
      headers: { authorization: auth },
    }),
    state.env,
  );
  assert.equal(res.status, 200);
  const etag = res.headers.get("etag");
  assert.ok(etag, "WebDAV 必须透传 ETag");
  await res.text();
  assert.equal(s3B.requests.length - beforeB, 0, "不得向别的节点发请求");

  // 另一个节点的 ETag：拿来续传必须 412
  const idB = await uploadTo(1, "dav-etag-other.txt", "other-body");
  const resB = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${idB}?proxy=1`),
    { params: { id: idB } },
  );
  const etagB = resB.headers.get("etag")!;
  await resB.arrayBuffer();

  const stale = await handleWebDAV(
    new Request("http://localhost/api/webdav/dav-etag.txt", {
      headers: { authorization: auth, range: "bytes=0-3", "if-range": etagB },
    }),
    state.env,
  );
  assert.equal(stale.status, 412, "跨节点的 ETag 必须被拒");
  assert.equal(await stale.text(), "");
});

test("秒传共享 key：源文件被覆盖后，副本的日期形式续传必须 412（否则拼出损坏文件）", async () => {
  // 这是 I-1 复查时发现的**真实漏洞**的端到端复现：
  //
  //   秒传 → 两行文件记录指向**同一个** B2 对象（同一个 key）
  //   源文件被 WebDAV 覆盖写 → 该 key 的对象被替换
  //   但**只有源文件那一行**的 updated_at 被更新，副本那一行没动
  //
  // 若 Last-Modified / If-Range 日期形式拿 DB 的 updated_at 当版本信号，
  // 副本的客户端会拿到「条件成立」的放行，把**新内容**的那一段
  // **追加到旧内容后面** —— 长度对、内容错的静默损坏。
  //
  // 正确做法：Last-Modified 用**上游对象真实的 mtime**（覆盖写必变）。
  const checkRoute = await import("../app/api/upload/check/route.ts");
  const auth = "Basic " + Buffer.from(`${ADMIN_EMAIL}:${USER_PASSWORD}`).toString("base64");
  const updatedAtOf = (id: string) =>
    (sqlite.prepare("SELECT updated_at FROM files WHERE id = ?").get(id) as any).updated_at;

  // 源文件在节点 A
  const srcId = await uploadTo(0, "shared-key-src.txt", "version-one");
  const src = fileRows().find((r) => r.id === srcId)!;
  assert.equal(src.node_id, NODE_A);

  // 把对象 mtime 固定成明确的值（上传刚发生，mtime 是「现在」）
  const t1 = new Date("2026-03-04T05:06:07.000Z");
  const objKey = objectKeyOn(s3A, src.r2_key);
  s3A.objects.set(objKey, { ...s3A.objects.get(objKey)!, lastModified: t1 });

  // 秒传：新建一行，指向**同一个对象**
  const hash = "c".repeat(64);
  sqlite.prepare("UPDATE files SET hash = ? WHERE id = ?").run(hash, srcId);
  const checkRes = await checkRoute.POST(
    new Request("http://localhost/api/upload/check", {
      method: "POST",
      body: JSON.stringify({ hash, name: "shared-key-copy.txt", size: 11, parentId: null }),
      headers: { "content-type": "application/json" },
    }),
  );
  assert.equal(checkRes.status, 200);
  const checkBody = (await checkRes.json()) as { exists: boolean; id?: string };
  assert.equal(checkBody.exists, true, "应命中秒传");
  const copyId = checkBody.id!;
  const copy = fileRows().find((r) => r.id === copyId)!;
  assert.equal(copy.r2_key, src.r2_key, "秒传的两行必须指向同一个对象");
  assert.equal(copy.node_id, src.node_id, "秒传副本必须与源文件同节点");

  // 客户端下载副本，拿到当前版本标识
  const first = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${copyId}?proxy=1`),
    { params: { id: copyId } },
  );
  const lastModified = first.headers.get("last-modified");
  assert.equal(lastModified, t1.toUTCString(), "必须声明上游对象真实的 mtime");
  await first.arrayBuffer();

  const copyUpdatedBefore = updatedAtOf(copyId);

  // 源文件被 WebDAV 覆盖写 → **同一个 key** 的对象被替换
  const putRes = await handleWebDAV(
    new Request("http://localhost/api/webdav/shared-key-src.txt", {
      method: "PUT",
      body: "version-two",
      headers: {
        authorization: auth,
        "content-length": String(Buffer.byteLength("version-two")),
      },
    }),
    state.env,
  );
  assert.equal(putRes.status, 204, "WebDAV 覆盖写应成功");

  // 机制确认：对象已被替换，但**副本那一行的 updated_at 没动**
  // —— 这正是不能拿 DB 时间戳当版本信号的原因
  assert.equal(
    updatedAtOf(copyId),
    copyUpdatedBefore,
    "副本那一行的 updated_at 不会因源文件被覆盖而更新——这正是不能拿它当版本信号的原因",
  );

  // 客户端用旧日期续传副本 → 必须 412
  const res = await downloadRoute.GET(
    new Request(`http://localhost/api/download/${copyId}?proxy=1`, {
      headers: { range: "bytes=0-3", "if-range": lastModified! },
    }),
    { params: { id: copyId } },
  );
  assert.equal(res.status, 412, "共享 key 的对象已被覆盖，日期形式的续传必须被拒");
  assert.equal(await res.text(), "", "412 不得回传内容");
});
