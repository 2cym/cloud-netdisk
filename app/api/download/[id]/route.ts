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
  buildRangeAwareResponse,
  checkIfRange,
  contentDisposition,
  parseRangeHeader,
  rangeNotSatisfiable,
} from "@/lib/download-response";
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
  const rawRange = req.headers.get("range");
  const range = parseRangeHeader(rawRange);
  const ifRange = req.headers.get("if-range");

  // ---- 直传模式：鉴权已通过，签发短时效预签名 URL 让浏览器直连 B2 ----
  //
  // 重要约束：**只有不带 Range 的整段下载才走直传**。
  // 实测（真实 B2，第二轮）：Range 必须参与签名（SignedHeaders 含 range）
  // 才会被真正分段；预签名 URL 的签名头只有 host，带 Range 时 B2
  // 仍会分段返回 206，但这条路径的签名无法覆盖客户端后续的 Range 头，
  // 语义不受控。因此：
  //   - 带 Range 的请求 → 走 Worker 中转（Range 参与签名，行为确定可验证）
  //   - 不带 Range 的请求 → 直传，绕过 Worker 中转，收益最大
  //
  // 注：直传路径的**读取错误由 B2 直接返回给浏览器**（B2 自己的报文里
  // 会写明 "cap exceeded" 等原因），因此只有中转路径需要
  // upstreamFailureResponse 做错误分类。
  //
  // **但带 If-Range 的请求一律走中转**（`wantVersionCheck`）：
  // 直传路径由 B2 直接产出最终响应，应用侧拿不到当前 ETag，
  // 也就**无法判断客户端声明的版本是否已经过期**。
  // 而 `parseRangeHeader` 会把「多段 Range」「非法 Range」都归一化成 null，
  // 于是它们原本会落到直传 —— 那条路上 If-Range 判定被完全绕过，
  // 客户端可能把新版本的整份内容追加到旧版本后面（静默损坏）。
  // 命中这个组合时改走中转，代价只是这一次请求多一跳 Worker。
  const wantVersionCheck = Boolean(rawRange) && Boolean(ifRange);
  if (!forceProxy && !range && !wantVersionCheck) {
    // ---- 直传的配额预扣：必须在签发预签名 URL **之前** ----
    // 直传一旦签发，浏览器就会直接向 B2 取数，应用再也无法收回，
    // 因此额度必须先扣下，否则限额可以被无限绕过。
    // 直传看不到真实字节，按文件大小估算（见 lib/download-quota.ts 的计量口径）。
    const directReserve = await reserveDownloadQuota(
      db,
      session.user.id,
      session.user.email,
      row.size,
    );
    if (!directReserve.ok) {
      return quotaExceededResponse(directReserve);
    }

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
      // 直传没有真正发生 → 把刚才预扣的额度还回去，
      // 下面的中转路径会按实际请求重新预扣。
      await releaseDownloadQuota(db, session.user.id, row.size, directReserve.day);
    }
  }

  // ---- 中转模式：Range 透传 + 流式回吐 ----
  //
  // 配额预扣放在**取上游之前**：超限时不应该先去 B2 拉数据
  // （那会白白消耗 B2 额度，正是这个功能要省的东西）。
  const proxyBytes = expectedDownloadBytes(range, row.size);
  const proxyReserve = await reserveDownloadQuota(
    db,
    session.user.id,
    session.user.email,
    proxyBytes,
  );
  if (!proxyReserve.ok) {
    return quotaExceededResponse(proxyReserve);
  }

  const upstream = await storage.getObject(row.r2Key, range);

  // 上游错误优先：配额触顶(403)/凭据失效(401)/对象缺失(404) 不能被 412 掩盖
  if (!upstream.ok && upstream.status !== 206 && upstream.status !== 416) {
    // 上游拒绝 / 故障 ≠ 文件不存在：
    // 403（配额触顶）、401（凭据失效）、5xx 等都映射成 5xx，
    // 只有真正的 404 才回「文件不存在」。
    // 这次请求一个字节都没传出去 → 归还预扣的额度。
    await releaseDownloadQuota(db, session.user.id, proxyBytes, proxyReserve.day);
    return await upstreamFailureResponse(upstream);
  }

  // If-Range 前置条件：客户端声明的「我手上那份」已经不是当前版本 → 412。
  // 必须在错误分类之后判断，否则上游 403 会被误报成 412（排障方向全错）。
  const precondition = checkIfRange(req, upstream);
  if (precondition) {
    await releaseDownloadQuota(db, session.user.id, proxyBytes, proxyReserve.day);
    return precondition;
  }

  if (upstream.status === 416) {
    await releaseDownloadQuota(db, session.user.id, proxyBytes, proxyReserve.day);
    return rangeNotSatisfiable(row.size, upstream);
  }

  // 兜底在 buildRangeAwareResponse 里：上游忽略了 Range（200 + 全量）时，
  // 自己裁剪出请求的那一段。绝不能把整份文件当成「这一段」回给客户端，
  // 否则分段下载会拼出损坏的文件。
  return buildRangeAwareResponse(upstream, range, row.size, {
    name: row.name,
    mime: row.mime,
  });
}

/** 配额超限的响应：429 + Retry-After（下一个 UTC 日零点） */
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
