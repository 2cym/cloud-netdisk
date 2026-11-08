import { and, eq, inArray } from "drizzle-orm";
import { files, type FileRow } from "@/drizzle/schema";
import { getDb, type Db, type Env } from "@/lib/db";
import { checkQuota } from "@/lib/quota";
import { storageKey } from "@/lib/storage";
import { getActiveNode, getStorageForNode } from "@/lib/storage-nodes";
import { collectSubtree } from "@/lib/file-tree";
import { authenticateDav, unauthorized, type DavUser } from "./auth";
import {
  davHref,
  davSegments,
  findChild,
  listChildren,
  resolveDavPath,
} from "./paths";

const ALLOW = "OPTIONS, HEAD, GET, PUT, DELETE, PROPFIND, MKCOL, MOVE";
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

function optionsResponse() {
  return new Response(null, {
    status: 200,
    headers: {
      DAV: "1, 2",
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

  const storage = await getStorageForNode(db, env, node.nodeId);
  const upstream = await storage.getObject(
    node.r2Key,
    req.headers.get("range"),
  );

  if (!upstream.ok && upstream.status !== 206) {
    return text(502, "Bad Gateway");
  }

  const headers = new Headers();
  headers.set(
    "Content-Type",
    node.mime || upstream.headers.get("content-type") || "application/octet-stream",
  );
  headers.set("Last-Modified", httpDate(node.updatedAt));
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "no-store");

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);

  // 直接透传上游流，不聚合到内存
  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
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

  const active = await getActiveNode(db);
  // 覆盖写复用原节点，避免旧对象残留在另一个桶里
  const nodeIdForWrite = existing?.nodeId ?? active?.id ?? null;
  const storage = await getStorageForNode(db, env, nodeIdForWrite);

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
        // 内容已变，旧 SHA-256 失效：置空避免秒传把旧内容错配给他人
        hash: null,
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

// ---------- 入口 ----------

export async function handleWebDAV(req: Request, env: Env): Promise<Response> {
  try {
    // 能力发现不要求鉴权：客户端先探测再认证是标准流程
    if (req.method === "OPTIONS") return optionsResponse();

    const user = await authenticateDav(req, env);
    if (!user) return unauthorized();

    const db = getDb(env);
    const url = new URL(req.url);
    const segs = davSegments(url.pathname);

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
      default:
        return methodNotAllowed();
    }
  } catch (err) {
    console.error("[webdav] 未捕获异常", err);
    return text(500, "Internal Server Error");
  }
}
