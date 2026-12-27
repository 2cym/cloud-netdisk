export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { checkIfRange, parseRangeHeader, resolveLastModified } from "@/lib/download-response";
import { upstreamFailureResponse } from "@/lib/upstream-error";
import {
  DOWNLOAD_QUOTA_ERROR,
  DOWNLOAD_QUOTA_STATUS,
  expectedDownloadBytes,
  releaseDownloadQuota,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
} from "@/lib/download-quota";

/**
 * 在线预览：把客户端的 Range 原样转发给 B2，并把 200/206/416 与
 * Content-Range / Accept-Ranges 原样回吐，让视频可拖动进度条。
 *
 * 全程 `new Response(res.body)` 直接透传 ReadableStream，
 * 绝不 arrayBuffer() 聚合，避免 Worker 128MB 内存上限被打爆（1102）。
 */

/** 会把上传内容当可执行文档解析的类型，一律降级为纯文本，防止同源 XSS */
const FORCE_TEXT = new Set([
  "text/html",
  "application/xhtml+xml",
  "application/xml",
  "text/xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/css",
]);

function resolveContentType(mime: string | null): {
  type: string;
  sandbox: boolean;
} {
  const m = (mime || "").toLowerCase().split(";")[0].trim();
  if (!m) return { type: "application/octet-stream", sandbox: false };

  if (FORCE_TEXT.has(m)) {
    // 纯文本方式返回：iframe 里只是源码，不会执行脚本
    return { type: "text/plain; charset=utf-8", sandbox: false };
  }
  if (m === "image/svg+xml") {
    // SVG 可内嵌脚本：保留类型以便 <img> 正常显示，但用 CSP sandbox 禁止执行
    return { type: m, sandbox: true };
  }
  return { type: m, sandbox: false };
}

function inlineDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

async function resolveFile(id: string) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return { error: NextResponse.json({ error: "unauthorized" }, { status: 401 }) };
  }

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, id), eq(files.userId, session.user.id)))
    .get();

  if (!row || row.isFolder || !row.r2Key) {
    return { error: NextResponse.json({ error: "not_found" }, { status: 404 }) };
  }
  return { e, db, row, session };
}

async function buildResponse(req: Request, id: string, withBody: boolean) {
  const resolved = await resolveFile(id);
  if ("error" in resolved) return resolved.error;
  const { e, db, row, session } = resolved;

  // Range 必须先归一化再转发：
  // 多段 Range 会让上游返回 multipart/byteranges（本路由会用 DB 里的 mime
  // 覆盖 Content-Type，客户端拿到的是类型错误的多段响应），
  // 非法 Range 会让上游直接报错（→ 502）而不是像以前那样降级成整段下载。
  // 归一化后两者都退回整段下载，与三处下载入口口径一致。
  const range = parseRangeHeader(req.headers.get("range"));
  // 预览必须命中文件自身的节点；节点缺失时返回明确错误，不回退到默认桶
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }

  // ---- 配额预扣：预览同样从 B2 取真实字节，必须计入每日下载配额 ----
  //
  // 否则「每日下载限额」可以被预览口完全绕过（预览拉的是文件本体，不是元数据）。
  // HEAD 不取 body（只回响应头），**不消耗**额度；只有 GET 预扣。
  // 口径与四处下载入口一致：无 Range → 整个文件；有 Range → 该分段长度。
  const chargedBytes = withBody ? expectedDownloadBytes(range, row.size) : 0;
  const reserve = await reserveDownloadQuota(
    db,
    session.user.id,
    session.user.email,
    chargedBytes,
  );
  if (!reserve.ok) {
    return quotaExceededResponse(reserve);
  }

  let upstream: Response;
  try {
    upstream = await storage.getObject(row.r2Key as string, range);
  } catch (err) {
    console.error("Preview upstream error:", err);
    // 一个字节都没传出去 → 归还预扣的额度
    await releaseDownloadQuota(db, session.user.id, chargedBytes, reserve.day);
    return NextResponse.json({ error: "upstream_error" }, { status: 502 });
  }

  if (!upstream.ok && upstream.status !== 416) {
    // 与下载口同一套映射：上游拒绝（配额触顶）/故障 ≠ 文件不存在
    await releaseDownloadQuota(db, session.user.id, chargedBytes, reserve.day);
    return await upstreamFailureResponse(upstream);
  }

  // If-Range 前置条件：媒体续传（拖动进度条）时发现版本已变 → 412
  const precondition = checkIfRange(req, upstream);
  if (precondition) {
    await releaseDownloadQuota(db, session.user.id, chargedBytes, reserve.day);
    return precondition;
  }

  // 非法/越界 Range：按 S3 语义回 416，并带上总长度
  if (upstream.status === 416) {
    await releaseDownloadQuota(db, session.user.id, chargedBytes, reserve.day);
    const headers = new Headers({
      "Content-Range": upstream.headers.get("content-range") || `bytes */${row.size}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
    });
    return new Response(null, { status: 416, headers });
  }

  const { type, sandbox } = resolveContentType(row.mime);
  const headers = new Headers();
  headers.set("Content-Type", type);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Disposition", inlineDisposition(row.name));
  // 私有内容不做共享缓存；浏览器可自行对同一 URL 做条件请求
  headers.set("Cache-Control", "private, max-age=0, must-revalidate");
  headers.set("X-Content-Type-Options", "nosniff");
  // 允许 <iframe>/媒体元素跨域加载（同源场景下无副作用）
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges",
  );
  if (sandbox) {
    headers.set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    );
  }

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);
  // 透传上游 ETag：客户端据此声明 If-Range，服务端才能发现
  // 「续传期间对象被覆盖」并回 412（否则会拼出损坏的文件）。
  const etag = upstream.headers.get("etag");
  if (etag) headers.set("ETag", etag);
  // Last-Modified 与 If-Range 的日期形式配套：**声明什么，就拿什么比**。
  // 这里用上游对象真实的 mtime，而不是 DB 的 updated_at ——
  // 后者在「秒传共享 key」时不会随对象内容变化而更新，会漏判版本冲突。
  const lastModified = resolveLastModified(upstream);
  if (lastModified) headers.set("Last-Modified", lastModified);

  // 流式透传：直接把上游 ReadableStream 交给运行时，零拷贝、零聚合
  return new Response(withBody ? (upstream.body as ReadableStream) : null, {
    status: upstream.status, // 200 或 206
    headers,
  });
}

export async function GET(
  req: Request,
  { params }: { params: { id: string } },
) {
  return buildResponse(req, params.id, true);
}

export async function HEAD(
  req: Request,
  { params }: { params: { id: string } },
) {
  return buildResponse(req, params.id, false);
}

/** 配额超限的响应：429 + Retry-After（下一个 UTC 日零点），与四处下载入口一致 */
function quotaExceededResponse(check: { used: number; quota: number }) {
  return NextResponse.json(
    {
      error: DOWNLOAD_QUOTA_ERROR,
      used: check.used,
      quota: check.quota,
    },
    {
      status: DOWNLOAD_QUOTA_STATUS,
      headers: { "Retry-After": String(secondsUntilUtcMidnight()) },
    },
  );
}
