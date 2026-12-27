import { and, eq, inArray, lt } from "drizzle-orm";
import { files, webdavLocks, type FileRow } from "@/drizzle/schema";
import { getDb, type Db, type Env } from "@/lib/db";
import { checkQuota } from "@/lib/quota";
import { storageKey } from "@/lib/storage";
import {
  buildRangeAwareResponse,
  checkIfRange,
  parseRangeHeader,
  parseRangeSpec,
  rangeNotSatisfiable,
  resolveLastModified,
} from "@/lib/download-response";
import { getStorageForNode, pickStorageForWrite, storageNodeErrorPayload } from "@/lib/storage-nodes";
import {
  DOWNLOAD_QUOTA_ERROR,
  DOWNLOAD_QUOTA_STATUS,
  expectedDownloadBytes,
  releaseDownloadQuota,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
} from "@/lib/download-quota";
import { collectSubtree } from "@/lib/file-tree";
import { authenticateDav, unauthorized, type DavUser } from "./auth";
import {
  davHref,
  davSegments,
  findChild,
  listChildren,
  resolveDavPath,
} from "./paths";

const ALLOW =
  "OPTIONS, HEAD, GET, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK";
const MAX_PROP_ENTRIES = 5000;

// ---------- 通用响应 ----------

function text(status: number, body = "", extra?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...extra },
  });
}

function notFound() {
  return text(404, "Not Found");
}

function methodNotAllowed() {
  return text(405, "Method Not Allowed", { Allow: ALLOW });
}

function conflict() {
  return text(409, "Conflict");
}

/**
 * 多节点路由错误 → WebDAV 响应。
 * 节点缺失时明确回 424/503，而不是把请求悄悄打到环境变量兜底桶上。
 */
function storageFault(err: unknown): Response {
  const payload = storageNodeErrorPayload(err);
  if (!payload) {
    console.error("[webdav] 存储异常", err);
    return text(500, "Internal Server Error");
  }
  return text(payload.status, `${payload.error}: ${payload.message}`);
}

function optionsResponse() {
  return new Response(null, {
    status: 200,
    headers: {
      DAV: "1, 2, 3",
      "MS-Author-Via": "DAV",
      Allow: ALLOW,
      "Accept-Ranges": "bytes",
      "Content-Length": "0",
      "Cache-Control": "no-store",
    },
  });
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function httpDate(d: Date | null | undefined): string {
  return (d ?? new Date()).toUTCString();
}

// ---------- PROPFIND ----------

function renderResponse(
  href: string,
  row: FileRow | null,
  name: string,
  isCollection: boolean,
): string {
  const props: string[] = [
    `<D:displayname>${xmlEscape(name)}</D:displayname>`,
    `<D:resourcetype>${isCollection ? "<D:collection/>" : ""}</D:resourcetype>`,
    `<D:getlastmodified>${httpDate(row?.updatedAt)}</D:getlastmodified>`,
    `<D:creationdate>${(row?.createdAt ?? new Date()).toISOString()}</D:creationdate>`,
    `<D:getcontentlength>${isCollection ? 0 : row?.size ?? 0}</D:getcontentlength>`,
    // 声明支持独占写锁，Office / Windows 依此决定是否走 LOCK 流程
    "<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>",
    "<D:lockdiscovery/>",
  ];
  if (!isCollection) {
    props.push(
      `<D:getcontenttype>${xmlEscape(
        row?.mime || "application/octet-stream",
      )}</D:getcontenttype>`,
    );
  }

  return [
    "<D:response>",
    `<D:href>${xmlEscape(href)}</D:href>`,
    "<D:propstat>",
    `<D:prop>${props.join("")}</D:prop>`,
    "<D:status>HTTP/1.1 200 OK</D:status>",
    "</D:propstat>",
    "</D:response>",
  ].join("");
}

async function onPropfind(
  db: Db,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  const depth = (req.headers.get("depth") ?? "1").trim().toLowerCase();
  const { node } = await resolveDavPath(db, user.id, segs);

  const isRoot = segs.length === 0;
  if (!isRoot && !node) return notFound();

  const selfIsCollection = isRoot || Boolean(node?.isFolder);
  const items: string[] = [
    renderResponse(
      davHref(segs, selfIsCollection),
      node,
      isRoot ? "WebDAV" : node!.name,
      selfIsCollection,
    ),
  ];

  if (depth !== "0" && selfIsCollection) {
    const maxLevel = depth === "infinity" ? 32 : 1;
    const stack: { parentId: string | null; segs: string[]; level: number }[] = [
      { parentId: node?.id ?? null, segs, level: 0 },
    ];
    let count = 0;

    while (stack.length > 0 && count < MAX_PROP_ENTRIES) {
      const cur = stack.shift()!;
      const children = await listChildren(db, user.id, cur.parentId);

      for (const child of children) {
        if (count >= MAX_PROP_ENTRIES) break;
        count += 1;

        const childSegs = [...cur.segs, child.name];
        items.push(
          renderResponse(
            davHref(childSegs, child.isFolder),
            child,
            child.name,
            child.isFolder,
          ),
        );

        // 仅 Depth: infinity 递归；Windows 资源管理器通常用 Depth: 1
        if (depth === "infinity" && child.isFolder && cur.level + 1 < maxLevel) {
          stack.push({
            parentId: child.id,
            segs: childSegs,
            level: cur.level + 1,
          });
        }
      }
    }
  }

  const xml = `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${items.join("")}</D:multistatus>`;

  return new Response(xml, {
    status: 207,
    headers: {
      "Content-Type": 'application/xml; charset="utf-8"',
      "Cache-Control": "no-store",
    },
  });
}

// ---------- GET / HEAD ----------

async function onGet(
  db: Db,
  env: Env,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  if (segs.length === 0) return methodNotAllowed();

  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();
  if (node.isFolder) return methodNotAllowed();
  if (!node.r2Key) return notFound();

  // GET 必须读取文件自身所属节点的对象
  let storage;
  try {
    storage = await getStorageForNode(db, env, node.nodeId);
  } catch (err) {
    return storageFault(err);
  }
  // Range 先归一化再转发：多段 / 非法 Range 一律退回整段下载，
  // 避免上游返回 multipart/byteranges 或直接报错（→ 502）。
  // 与三处下载入口保持同一口径。
  const range = parseRangeHeader(req.headers.get("range"));

  // ---- 配额预扣：WebDAV 的下载流量同样记在账号上 ----
  // HEAD 不取 body，**不消耗**额度；只有 GET 才预扣。
  const isHead = req.method === "HEAD";
  const chargedBytes = isHead ? 0 : expectedDownloadBytes(range, node.size);
  const reserve = await reserveDownloadQuota(db, user.id, user.email, chargedBytes);
  if (!reserve.ok) {
    return text(
      DOWNLOAD_QUOTA_STATUS,
      DOWNLOAD_QUOTA_ERROR,
      { "Retry-After": String(secondsUntilUtcMidnight()) },
    );
  }

  const upstream = await storage.getObject(node.r2Key, range);

  if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
    await upstream.body?.cancel().catch(() => {});
    await releaseDownloadQuota(db, user.id, chargedBytes, reserve.day);
    return text(502, "Bad Gateway");
  }

  // If-Range 前置条件：客户端续传的那份已经过期 → 412。
  // 与三处下载入口同一口径：宁可不放行分段，也不拼出损坏的文件。
  const precondition = checkIfRange(req, upstream);
  if (precondition) {
    await upstream.body?.cancel().catch(() => {});
    await releaseDownloadQuota(db, user.id, chargedBytes, reserve.day);
    return precondition;
  }

  // 上游自己回了 416（越界）：补上权威的总长度。
  if (upstream.status === 416) {
    await upstream.body?.cancel().catch(() => {});
    await releaseDownloadQuota(db, user.id, chargedBytes, reserve.day);
    return rangeNotSatisfiable(node.size, upstream);
  }

  // HEAD：只要头不要 body。
  // 不能为了算 Content-Range 去把整个文件从上游拉下来，所以这里单独走一条路径，
  // 但状态码口径必须与 GET 一致（越界同样是 416）。
  if (req.method === "HEAD") {
    const total = Number(upstream.headers.get("content-length") || node.size || 0);
    if (range && upstream.status === 200 && total > 0 && !parseRangeSpec(range, total)) {
      await upstream.body?.cancel().catch(() => {});
      return rangeNotSatisfiable(total, upstream);
    }
    await upstream.body?.cancel().catch(() => {});
    const headers = davResponseHeaders(upstream, node);
    const len = upstream.headers.get("content-length");
    if (len) headers.set("Content-Length", len);
    const cr = upstream.headers.get("content-range");
    if (cr) headers.set("Content-Range", cr);
    return new Response(null, { status: upstream.status, headers });
  }

  // GET：与三处下载入口**同一套** Range 口径（lib/download-response）：
  //   1. 上游给了正确的分段（206）→ 原样透传；
  //   2. 上游忽略了 Range（200 + 全量）→ **自己裁剪**出请求的那一段；
  //      （绝不能把整份文件当成「这一段」回给客户端，否则分段下载会拼出损坏的文件）
  //   3. 区间无法满足（越界）→ 合成 416 + `bytes */<total>`。
  const built = await buildRangeAwareResponse(upstream, range, node.size, {
    name: node.name,
    mime: node.mime,
  });
  const headers = davResponseHeaders(upstream, node);
  const len = built.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const cr = built.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);
  return new Response(built.body, { status: built.status, headers });
}

/**
 * WebDAV GET / HEAD 的响应头。
 *
 * 与三处下载入口**刻意不同**的两点：
 * - **不带 Content-Disposition**：WebDAV 客户端（Windows 资源管理器、rclone）
 *   把正文当文件内容处理，强制 attachment 只会让部分客户端把内容存成「下载的附件」。
 * - **Cache-Control: no-store**（而不是 `private, no-store`）：沿用本路由原有口径，
 *   私有文件同样不被任何中间缓存留存。
 */
function davResponseHeaders(upstream: Response, node: { mime: string | null }): Headers {
  const headers = new Headers();
  headers.set(
    "Content-Type",
    node.mime || upstream.headers.get("content-type") || "application/octet-stream",
  );
  // Last-Modified 用**上游对象真实的 mtime**（与 If-Range 日期形式同一个基准），
  // 而不是 DB 的 updated_at：后者在「秒传共享 key」时不会随对象内容变化而更新。
  const lastModified = resolveLastModified(upstream);
  if (lastModified) headers.set("Last-Modified", lastModified);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");
  // 透传上游 ETag：WebDAV 客户端据此做条件请求 / If-Range
  const etag = upstream.headers.get("etag");
  if (etag) headers.set("ETag", etag);
  return headers;
}

// ---------- PUT ----------

async function onPut(
  db: Db,
  env: Env,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  if (segs.length === 0) return methodNotAllowed();

  const name = segs[segs.length - 1];
  const parentSegs = segs.slice(0, -1);
  const parentNode = parentSegs.length
    ? (await resolveDavPath(db, user.id, parentSegs)).node
    : null;
  if (parentSegs.length && (!parentNode || !parentNode.isFolder)) return conflict();

  const parentId = parentNode?.id ?? null;
  const existing = await findChild(db, user.id, parentId, name);
  if (existing?.isFolder) return methodNotAllowed();

  // 区分"未提供长度"与"长度为 0"：0 字节文件是合法的
  const lenHeader = req.headers.get("content-length");
  if (lenHeader == null && req.body) {
    // B2 的流式 PUT 必须带 Content-Length；分块传输直接拒绝，避免把请求读进内存
    return text(411, "Length Required");
  }
  const declared = Number(lenHeader ?? "0");
  const size = Number.isFinite(declared) && declared > 0 ? declared : 0;

  if (!existing) {
    const quota = await checkQuota(db, user.id, user.email, size);
    if (!quota.ok) return text(507, "Insufficient Storage");
  }

  // 覆盖写沿用文件原本的节点（保持同桶，避免旧对象残留在另一个桶里）；
  // 新建文件才在启用节点中选择。节点缺失/全部停用时明确报错。
  let storage;
  let nodeIdForWrite: string | null;
  try {
    const target = await pickStorageForWrite(db, env, {
      existing: Boolean(existing),
      existingNodeId: existing?.nodeId ?? null,
    });
    storage = target.storage;
    nodeIdForWrite = target.nodeId;
  } catch (err) {
    return storageFault(err);
  }

  const fileId = existing?.id ?? crypto.randomUUID();
  const key = storageKey(user.id, fileId, name);
  const mime = req.headers.get("content-type") || "application/octet-stream";
  const body = req.body ?? new Blob([]).stream();

  try {
    await storage.put(key, body, mime, size);
  } catch (err) {
    console.error("[webdav] PUT 写入失败", err);
    return text(502, "Bad Gateway");
  }

  const now = new Date();
  if (existing) {
    await db
      .update(files)
      .set({
        size,
        mime,
        r2Key: key,
        nodeId: nodeIdForWrite,
        updatedAt: now,
        // 内容已变，旧 SHA-256 与旧缩略图都失效
        hash: null,
        thumbnailKey: null,
      })
      .where(eq(files.id, existing.id))
      .run();
  } else {
    await db.insert(files).values({
      id: fileId,
      userId: user.id,
      parentId,
      name,
      isFolder: false,
      size,
      mime,
      r2Key: key,
      nodeId: nodeIdForWrite,
      createdAt: now,
      updatedAt: now,
    });
  }

  return new Response(null, { status: existing ? 204 : 201 });
}

// ---------- MKCOL ----------

async function onMkcol(
  db: Db,
  user: DavUser,
  segs: string[],
): Promise<Response> {
  if (segs.length === 0) return methodNotAllowed();

  const name = segs[segs.length - 1];
  const parentSegs = segs.slice(0, -1);
  const parentNode = parentSegs.length
    ? (await resolveDavPath(db, user.id, parentSegs)).node
    : null;
  if (parentSegs.length && (!parentNode || !parentNode.isFolder)) return conflict();

  const parentId = parentNode?.id ?? null;
  const existing = await findChild(db, user.id, parentId, name);
  if (existing) return methodNotAllowed();

  const now = new Date();
  await db.insert(files).values({
    id: crypto.randomUUID(),
    userId: user.id,
    parentId,
    name,
    isFolder: true,
    size: 0,
    createdAt: now,
    updatedAt: now,
  });

  return new Response(null, { status: 201 });
}

// ---------- DELETE ----------

async function onDelete(
  db: Db,
  user: DavUser,
  segs: string[],
): Promise<Response> {
  if (segs.length === 0) return text(403, "Forbidden");

  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();

  // 软删除：文件夹连带整棵子树进回收站
  const { ids } = node.isFolder
    ? await collectSubtree(db, user.id, node.id)
    : { ids: [node.id] };

  const now = new Date();
  for (let i = 0; i < ids.length; i += 50) {
    const slice = ids.slice(i, i + 50);
    await db
      .update(files)
      .set({ isDeleted: true, deletedAt: now, updatedAt: now })
      .where(and(eq(files.userId, user.id), inArray(files.id, slice)))
      .run();
  }

  return new Response(null, { status: 204 });
}

// ---------- MOVE ----------

async function onMove(
  db: Db,
  user: DavUser,
  segs: string[],
  req: Request,
  base: URL,
): Promise<Response> {
  if (segs.length === 0) return text(403, "Forbidden");

  const destination = req.headers.get("destination");
  if (!destination) return text(400, "Destination header required");

  let destUrl: URL;
  try {
    destUrl = new URL(destination, base.origin);
  } catch {
    return text(400, "Invalid Destination header");
  }

  const destSegs = davSegments(destUrl.pathname);
  if (destSegs.length === 0) return text(403, "Forbidden");

  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();

  // 禁止把文件夹移动到自身或子孙目录
  if (
    node.isFolder &&
    destSegs.length > segs.length &&
    segs.every((s, i) => destSegs[i] === s)
  ) {
    return conflict();
  }

  const destName = destSegs[destSegs.length - 1];
  const destParentSegs = destSegs.slice(0, -1);
  const destParent = destParentSegs.length
    ? (await resolveDavPath(db, user.id, destParentSegs)).node
    : null;
  if (destParentSegs.length && (!destParent || !destParent.isFolder)) return conflict();

  const destParentId = destParent?.id ?? null;
  const dup = await findChild(db, user.id, destParentId, destName);

  if (dup && dup.id !== node.id) {
    const overwrite = (req.headers.get("overwrite") ?? "T").toUpperCase() !== "F";
    if (!overwrite) return text(412, "Precondition Failed");

    // 覆盖：目标先软删除
    const now = new Date();
    await db
      .update(files)
      .set({ isDeleted: true, deletedAt: now, updatedAt: now })
      .where(and(eq(files.userId, user.id), eq(files.id, dup.id)))
      .run();
  }

  await db
    .update(files)
    .set({ parentId: destParentId, name: destName, updatedAt: new Date() })
    .where(and(eq(files.userId, user.id), eq(files.id, node.id)))
    .run();

  return new Response(null, { status: dup && dup.id !== node.id ? 204 : 201 });
}

// ---------- COPY ----------

/** 统计子树总字节数，用于复制前的配额校验 */
async function subtreeBytes(db: Db, userId: string, node: FileRow): Promise<number> {
  if (!node.isFolder) return node.size ?? 0;

  let total = 0;
  const queue: string[] = [node.id];
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = await listChildren(db, userId, parentId);
    for (const child of children) {
      if (child.isFolder) queue.push(child.id);
      else total += child.size ?? 0;
    }
  }
  return total;
}

/** 递归复制节点：对象走 S3 CopyObject，数据库写入全新 id */
async function copyNode(
  db: Db,
  env: Env,
  user: DavUser,
  src: FileRow,
  parentId: string | null,
  name: string,
  depth: number,
): Promise<string | null> {
  if (depth > 32) return null;

  const id = crypto.randomUUID();
  const now = new Date();

  if (src.isFolder) {
    await db.insert(files).values({
      id,
      userId: user.id,
      parentId,
      name,
      isFolder: true,
      size: 0,
      createdAt: now,
      updatedAt: now,
    });

    const children = await listChildren(db, user.id, src.id);
    for (const child of children) {
      const ok = await copyNode(db, env, user, child, id, child.name, depth + 1);
      if (!ok) return null;
    }
    return id;
  }

  if (!src.r2Key) return null;

  const key = storageKey(user.id, id, name);
  // 复制始终发生在源文件所属的节点内部（S3 CopyObject 不能跨桶）
  let storage;
  try {
    storage = await getStorageForNode(db, env, src.nodeId);
  } catch (err) {
    console.error("[webdav] COPY 节点解析失败", src.r2Key, err);
    return null;
  }
  try {
    // 服务端复制：Worker 不接触文件内容
    await storage.copyObject(src.r2Key, key);
  } catch (err) {
    console.error("[webdav] COPY 对象失败", src.r2Key, err);
    return null;
  }

  await db.insert(files).values({
    id,
    userId: user.id,
    parentId,
    name,
    isFolder: false,
    size: src.size,
    mime: src.mime,
    r2Key: key,
    nodeId: src.nodeId,
    hash: src.hash,
    // 内容一致，缩略图对象可共享（删除时有引用检查兜底）
    thumbnailKey: src.thumbnailKey,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function onCopy(
  db: Db,
  env: Env,
  user: DavUser,
  segs: string[],
  req: Request,
  base: URL,
): Promise<Response> {
  if (segs.length === 0) return text(403, "Forbidden");

  const destination = req.headers.get("destination");
  if (!destination) return text(400, "Destination header required");

  let destSegs: string[];
  try {
    destSegs = davSegments(new URL(destination, base.origin).pathname);
  } catch {
    return text(400, "Invalid Destination header");
  }
  if (destSegs.length === 0) return text(403, "Forbidden");

  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();

  // 禁止复制到自身或子孙目录，否则会无限递归
  if (
    node.isFolder &&
    destSegs.length > segs.length &&
    segs.every((seg, i) => destSegs[i] === seg)
  ) {
    return conflict();
  }

  const destName = destSegs[destSegs.length - 1];
  const destParentSegs = destSegs.slice(0, -1);
  const destParent = destParentSegs.length
    ? (await resolveDavPath(db, user.id, destParentSegs)).node
    : null;
  if (destParentSegs.length && (!destParent || !destParent.isFolder)) return conflict();

  const destParentId = destParent?.id ?? null;
  const dup = await findChild(db, user.id, destParentId, destName);

  if (dup) {
    if (dup.id === node.id) return text(412, "Precondition Failed");
    const overwrite = (req.headers.get("overwrite") ?? "T").toUpperCase() !== "F";
    if (!overwrite) return text(412, "Precondition Failed");

    const now = new Date();
    const { ids } = dup.isFolder
      ? await collectSubtree(db, user.id, dup.id)
      : { ids: [dup.id] };
    for (let i = 0; i < ids.length; i += 50) {
      await db
        .update(files)
        .set({ isDeleted: true, deletedAt: now, updatedAt: now })
        .where(and(eq(files.userId, user.id), inArray(files.id, ids.slice(i, i + 50))))
        .run();
    }
  }

  // 复制会真实占用配额
  const bytes = await subtreeBytes(db, user.id, node);
  const quota = await checkQuota(db, user.id, user.email, bytes);
  if (!quota.ok) return text(507, "Insufficient Storage");

  const createdId = await copyNode(db, env, user, node, destParentId, destName, 0);
  if (!createdId) return text(502, "Bad Gateway");

  return new Response(null, { status: 201 });
}

// ---------- LOCK / UNLOCK ----------

function parseTimeoutSeconds(header: string | null, body: string): number {
  const clamp = (n: number) => Math.min(Math.max(Math.floor(n), 60), 86400);

  const fromHeader = header?.match(/Second-(\d+)/i);
  if (fromHeader) return clamp(Number(fromHeader[1]));

  const fromBody = body.match(/<[^>]*timeout[^>]*>\s*Second-(\d+)\s*</i);
  if (fromBody) return clamp(Number(fromBody[1]));

  if (/infinite/i.test(header ?? "") || /infinite/i.test(body)) return 86400;
  return 3600;
}

function parseOwner(body: string): string {
  const m = /<[^>]*owner[^>]*>([\s\S]*?)<\/[^>]*owner>/i.exec(body);
  if (!m) return "";
  return m[1].replace(/<[^>]+>/g, "").trim().slice(0, 256);
}

function activelockXml(
  token: string,
  href: string,
  seconds: number,
  owner: string,
): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth>${owner ? `<D:owner>${xmlEscape(owner)}</D:owner>` : ""}<D:timeout>Second-${seconds}</D:timeout><D:locktoken><D:href>${xmlEscape(token)}</D:href></D:locktoken><D:lockroot><D:href>${xmlEscape(href)}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`;
}

async function onLock(
  db: Db,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  if (segs.length === 0) return text(403, "Forbidden");

  const body = await req.text().catch(() => "");
  let created = false;

  let node = (await resolveDavPath(db, user.id, segs)).node;

  // lock-null：对尚不存在的资源加锁时先建 0 字节占位（Office 另存/新建会走到这里）
  if (!node) {
    const parentSegs = segs.slice(0, -1);
    const parent = parentSegs.length
      ? (await resolveDavPath(db, user.id, parentSegs)).node
      : null;
    if (parentSegs.length && (!parent || !parent.isFolder)) return conflict();

    const now = new Date();
    const id = crypto.randomUUID();
    await db.insert(files).values({
      id,
      userId: user.id,
      parentId: parent?.id ?? null,
      name: segs[segs.length - 1],
      isFolder: false,
      size: 0,
      createdAt: now,
      updatedAt: now,
    });
    node = (await resolveDavPath(db, user.id, segs)).node;
    created = true;
  }

  if (!node) return text(500, "Lock target unavailable");

  const seconds = parseTimeoutSeconds(req.headers.get("timeout"), body);
  const owner = parseOwner(body);
  const token = `opaquelocktoken:${crypto.randomUUID()}`;
  const expiresAt = new Date(Date.now() + seconds * 1000);

  // 同一文件的旧锁直接替换，避免多把锁互相干扰
  await db
    .delete(webdavLocks)
    .where(and(eq(webdavLocks.userId, user.id), eq(webdavLocks.fileId, node.id)))
    .run();

  await db.insert(webdavLocks).values({
    id: token,
    userId: user.id,
    fileId: node.id,
    expiresAt,
    createdAt: new Date(),
  });

  await db.update(files).set({ isLocked: true }).where(eq(files.id, node.id)).run();

  return new Response(activelockXml(token, davHref(segs, node.isFolder), seconds, owner), {
    status: created ? 201 : 200,
    headers: {
      "Content-Type": 'application/xml; charset="utf-8"',
      "Lock-Token": `<${token}>`,
      "Cache-Control": "no-store",
    },
  });
}

async function onUnlock(
  db: Db,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  const raw = req.headers.get("lock-token") ?? "";
  const token = raw.trim().replace(/^</, "").replace(/>$/, "");
  if (!token) return text(400, "Lock-Token header required");

  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();

  const row = await db
    .select({ id: webdavLocks.id })
    .from(webdavLocks)
    .where(and(eq(webdavLocks.id, token), eq(webdavLocks.fileId, node.id)))
    .get();
  if (!row) return text(409, "Lock token mismatch");

  await db.delete(webdavLocks).where(eq(webdavLocks.id, token)).run();

  const remain = await db
    .select({ id: webdavLocks.id })
    .from(webdavLocks)
    .where(eq(webdavLocks.fileId, node.id))
    .get();
  if (!remain) {
    await db.update(files).set({ isLocked: false }).where(eq(files.id, node.id)).run();
  }

  return new Response(null, { status: 204 });
}

// ---------- PROPPATCH ----------

async function onProppatch(
  db: Db,
  user: DavUser,
  segs: string[],
  req: Request,
): Promise<Response> {
  const { node } = await resolveDavPath(db, user.id, segs);
  if (!node) return notFound();

  const body = await req.text().catch(() => "");
  const href = davHref(segs, node.isFolder);

  // Office 保存时会用微软扩展属性覆盖修改时间
  const win32 = /Win32LastModifiedTime[^>]*>([^<]+)</i.exec(body);
  const davModified = /(?:D:)?getlastmodified[^>]*>([^<]+)</i.exec(body);

  const propName = win32
    ? '<Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/>'
    : "<D:getlastmodified/>";
  const rawValue = (win32?.[1] ?? davModified?.[1] ?? "").trim();

  let ok = false;
  if (rawValue) {
    const parsed = new Date(rawValue);
    if (!Number.isNaN(parsed.getTime())) {
      await db
        .update(files)
        .set({ updatedAt: parsed })
        .where(eq(files.id, node.id))
        .run();
      ok = true;
    }
  } else {
    // 没有可识别的时间属性：按成功处理，避免 Office 直接断开
    ok = true;
  }

  const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${propName}</D:prop><D:status>HTTP/1.1 ${ok ? "200 OK" : "403 Forbidden"}</D:status></D:propstat></D:response></D:multistatus>`;

  return new Response(xml, {
    status: 207,
    headers: {
      "Content-Type": 'application/xml; charset="utf-8"',
      "Cache-Control": "no-store",
    },
  });
}

// ---------- 入口 ----------

/** 清理过期锁：每次请求顺手做一次，成本是一条 DELETE */
async function purgeExpiredLocks(db: Db): Promise<void> {
  const now = new Date();
  const rows = await db
    .select({ id: webdavLocks.id, fileId: webdavLocks.fileId })
    .from(webdavLocks)
    .where(lt(webdavLocks.expiresAt, now))
    .all();
  if (rows.length === 0) return;

  await db.delete(webdavLocks).where(lt(webdavLocks.expiresAt, now)).run();

  const fileIds = [...new Set(rows.map((r) => r.fileId))];
  for (let i = 0; i < fileIds.length; i += 50) {
    await db
      .update(files)
      .set({ isLocked: false })
      .where(inArray(files.id, fileIds.slice(i, i + 50)))
      .run();
  }
}

export async function handleWebDAV(req: Request, env: Env): Promise<Response> {
  try {
    // 能力发现不要求鉴权：客户端先探测再认证是标准流程
    if (req.method === "OPTIONS") return optionsResponse();

    const user = await authenticateDav(req, env);
    if (!user) return unauthorized();

    const db = getDb(env);
    const url = new URL(req.url);
    const segs = davSegments(url.pathname);

    // 顺手清理过期锁，避免无人 UNLOCK 时留下永久锁定
    await purgeExpiredLocks(db);

    switch (req.method) {
      case "PROPFIND":
        return await onPropfind(db, user, segs, req);
      case "GET":
      case "HEAD":
        return await onGet(db, env, user, segs, req);
      case "PUT":
        return await onPut(db, env, user, segs, req);
      case "MKCOL":
        return await onMkcol(db, user, segs);
      case "DELETE":
        return await onDelete(db, user, segs);
      case "MOVE":
        return await onMove(db, user, segs, req, url);
      case "COPY":
        return await onCopy(db, env, user, segs, req, url);
      case "LOCK":
        return await onLock(db, user, segs, req);
      case "UNLOCK":
        return await onUnlock(db, user, segs, req);
      case "PROPPATCH":
        return await onProppatch(db, user, segs, req);
      default:
        return methodNotAllowed();
    }
  } catch (err) {
    console.error("[webdav] 未捕获异常", err);
    return text(500, "Internal Server Error");
  }
}
