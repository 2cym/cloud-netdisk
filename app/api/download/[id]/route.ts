export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import {
  buildDownloadResponse,
  buildRangeResponseFromFullBody,
  contentDisposition,
  parseRangeHeader,
  rangeNotSatisfiable,
} from "@/lib/download-response";

/**
 * GET /api/download/{id}
 *
 * 优化点（相对旧实现）：
 * 1. **Range 透传**：客户端带 Range 时向 B2 请求对应分段，
 *    返回 206 + Content-Range，支持断点续传与多线程分段下载。
 *    旧实现只走整流，客户端无法分段，大文件中断即从头再来。
 * 2. **受控签名直传**：默认把 302 重定向到一条短时效的 B2 预签名 URL，
 *    数据从 B2 直达浏览器，不再经过 Worker 中转。
 *    鉴权仍在本路由内完成（会话校验 + 文件归属校验），签名 URL 有效期
 *    默认 10 分钟且只对这一个对象有效。
 * 3. **缓存**：私有文件统一 `private, no-store`，
 *    既不泄露给别人，也不让过期内容被缓存住。
 *
 * `?proxy=1` 可强制走 Worker 中转（用于对比测量与排障）。
 */

export async function GET(
  req: Request,
  { params }: { params: { id: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;

  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const row = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, session.user.id)))
    .get();

  if (!row || !row.r2Key || row.isFolder || row.isDeleted) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 下载必须使用文件记录里的 nodeId 定位存储节点；
  // 节点不存在 / 配置损坏时明确报错，不允许静默回退到其它桶。
  let storage;
  try {
    storage = await getStorageForNode(db, e, row.nodeId);
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }

  const url = new URL(req.url);
  const forceProxy = url.searchParams.get("proxy") === "1";
  const range = parseRangeHeader(req.headers.get("range"));

  // ---- 直传模式：鉴权已通过，签发短时效预签名 URL 让浏览器直连 B2 ----
  //
  // 重要约束：**只有不带 Range 的整段下载才走直传**。
  // 实测（真实 B2，4 段并发）：预签名 URL 的签名头只有 host，
  // B2 不认未签名的 Range 头，会对每个分段请求都返回 200 全量内容，
  // 于是「分段下载」退化成「重复下载整文件」，断点续传也随之失效。
  // 因此：
  //   - 带 Range 的请求 → 必须走 Worker 中转（Range 透传，能真正分段）
  //   - 不带 Range 的请求 → 直传，绕过 Worker 中转，收益最大
  if (!forceProxy && !range) {
    try {
      const signedUrl = await storage.presignGet(row.r2Key, 600, {
        // 直传的最终响应由 B2 产生，文件名与类型必须由 B2 带上：
        // 否则浏览器会拿预签名 URL 的末段当文件名（对象 key 里的中文名
        // 已被 storageKey 洗成 "_"），text/plain、text/html 还会被内联渲染。
        contentDisposition: contentDisposition(row.name),
        contentType: row.mime ?? undefined,
      });
      // 302 重定向：浏览器随后自行向 B2 发请求。
      // 缓存策略必须是 no-store：签名 URL 带凭证，不能被任何中间层留存。
      return new Response(null, {
        status: 302,
        headers: {
          Location: signedUrl,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (err) {
      // 签名失败时退回中转，保证下载功能不中断（不吞错，只降级）
      console.error("[download] 预签名失败，回退中转:", err);
    }
  }

  // ---- 中转模式：Range 透传 + 流式回吐 ----
  const upstream = await storage.getObject(row.r2Key, range);

  if (upstream.status === 416) {
    return rangeNotSatisfiable(row.size, upstream);
  }
  if (!upstream.ok && upstream.status !== 206) {
    return NextResponse.json({ error: "object_missing" }, { status: 404 });
  }

  // 兜底：上游忽略了 Range（200 + 全量）→ 自己裁剪出请求的那一段。
  // 绝不能把整份文件当成「这一段」回给客户端，否则分段下载会拼出损坏的文件。
  if (range && upstream.status === 200) {
    const total = Number(upstream.headers.get("content-length") || row.size || 0);
    const sliced = await buildRangeResponseFromFullBody(upstream, range, total, {
      name: row.name,
      mime: row.mime,
      lastModified: row.updatedAt ?? null,
    });
    if (sliced) return sliced;
    return rangeNotSatisfiable(row.size, upstream);
  }

  return buildDownloadResponse(upstream, {
    name: row.name,
    mime: row.mime,
    lastModified: row.updatedAt ?? null,
  });
}
