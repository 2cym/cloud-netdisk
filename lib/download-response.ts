/**
 * 下载响应的公共工具。
 *
 * 抽出这里的唯一原因：主下载口、分享下载口、开放下载口三处的
 * Range / 状态码 / 缓存头必须**完全一致**，否则用户会遇到
 * 「有的链接能断点续传、有的不能」这种难以排查的问题。
 *
 * 关键语义：
 * 1. Range 语义：客户端要某一段，上游就必须只给这一段，
 *    并用 206 + Content-Range 如实描述给了哪一段；
 *    越界返回 416，并带上总长度。
 * 2. 缓存：文件是私有的，绝不能让 CDN / 共享缓存把 A 的文件给 B。
 *    一律 private，且不允许被中间缓存存储。
 * 3. 完整性：Content-Length 必须与实际字节数一致，
 *    否则断点续传会拼出损坏的文件。
 */

/** 下载响应的 disposition 模式 */
export type DownloadDisposition = "attachment" | "inline";

/** 一次 Range 请求解析出来的闭区间 */
export type RangeSpec = { start: number; end: number };

/** 下载响应头的统一策略参数 */
export type DownloadHeaderOptions = {
  /** 文件名（用于 Content-Disposition） */
  name: string;
  /** 期望的 Content-Type（数据库里的 mime） */
  mime?: string | null;
  /** attachment / inline，默认 attachment */
  disposition?: DownloadDisposition;
};

/** 生成 Content-Disposition，兼容非 ASCII 文件名 */
export function contentDisposition(name: string, mode: DownloadDisposition = "attachment") {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name);
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** 单段 Range 的语法：bytes=<start>-<end>（两端可各缺省一半） */
const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/i;

/**
 * 归一化 Range 头。
 *
 * - 只认 bytes 单位（大小写不敏感），统一归一化成小写 "bytes="；
 * - 只支持**单段**区间：多段 Range（bytes=0-9,20-29）会得到
 *   multipart/byteranges 响应，客户端无法直接拼接成完整文件，
 *   因此一律忽略并退回整段下载；
 * - 非法写法同样忽略（当作没有 Range）。
 */
export function parseRangeHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const raw = header.trim();
  const m = /^bytes=/i.exec(raw);
  if (!m) return null;
  if (!SINGLE_RANGE.test(raw)) return null;
  return `bytes=${raw.slice(m[0].length)}`;
}

/**
 * 把归一化的 Range 解析成实际区间。
 *
 * @param range      归一化后的 Range（parseRangeHeader 的输出）
 * @param totalSize  对象总长度（字节）
 * @returns 区间；无法满足（越界 / 非法）时返回 null（调用方回 416）
 */
export function parseRangeSpec(
  range: string | null | undefined,
  totalSize: number,
): RangeSpec | null {
  if (!range) return null;
  // 总长度未知时无法可靠计算区间（凭空造一个区间会让客户端拼出损坏的文件）
  if (!Number.isFinite(totalSize) || totalSize <= 0) return null;
  const m = SINGLE_RANGE.exec(range.trim());
  if (!m) return null;
  const startRaw = m[1] ?? "";
  const endRaw = m[2] ?? "";
  if (startRaw === "" && endRaw === "") return null;

  // 后缀区间 bytes=-N：文件的最后 N 字节
  if (startRaw === "") {
    const n = Number(endRaw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { start: Math.max(0, totalSize - n), end: totalSize - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isFinite(start)) return null;
  const last = totalSize - 1;
  if (start > last) return null;
  const end = endRaw === "" ? last : Math.min(Number(endRaw), last);
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
}

/**
 * 判断这次请求是否算「一次新下载的开始」。
 *
 * 口径：没有 Range，或者请求区间的**起点为 0**（大小写不敏感的写法也算）。
 * 续传段（起点 > 0）与后缀区间（`bytes=-N`）都不再计数，
 * 避免断点续传把下载次数虚增。
 */
export function isFirstRangeSegment(range: string | null | undefined): boolean {
  if (!range) return true;
  const m = SINGLE_RANGE.exec(range.trim());
  if (!m) return false;
  // 后缀区间（bytes=-N）不是「从头开始」
  if (m[1] === "") return false;
  const start = Number(m[1]);
  if (!Number.isFinite(start)) return false;
  return start === 0;
}

/**
 * 取本次响应对外声明的 `Last-Modified`（HTTP-date 字符串）。
 *
 * **只用上游（B2）的值，不用数据库的 `updated_at`。**
 *
 * 理由（这是一条真实的数据完整性漏洞，不是洁癖）：
 * - 上游那个是**对象真实的最后修改时间**——同一个 key 被覆盖写，它必变；
 * - 数据库那个只是「应用侧这一行记录的时间」。在**秒传共享 key**
 *   （两行文件记录指向同一个 B2 对象）时，覆盖写只会更新**其中一行**的
 *   `updated_at`，另一行仍是旧值。若拿它做 If-Range 的日期比较，
 *   客户端就会拿到「条件成立」的放行，把**新内容的那一段追加到旧内容后面**
 *   —— 长度对、内容错的静默损坏，正是本次要消灭的那一类。
 *
 * 上游没给 `Last-Modified` 时**不声明**这个头：
 * 声明一个我们不会拿来校验的值，等于给客户端一个假的版本承诺；
 * 而且客户端拿不到日期，也就不会用日期形式的 `If-Range`，
 * 自然改用 ETag 形式（那才是强校验）。
 */
export function resolveLastModified(upstream: Response | null | undefined): string | null {
  const raw = upstream?.headers.get("last-modified");
  if (!raw) return null;
  const t = Date.parse(raw);
  if (Number.isNaN(t)) return null;
  // 归一到秒精度：HTTP-date 本来就是秒级，且保证「声明」与「比较」用同一个值
  return new Date(t).toUTCString();
}

/** 三处下载共用的响应头策略 */
function commonDownloadHeaders(opts: DownloadHeaderOptions, upstream?: Response | null): Headers {
  const headers = new Headers();
  headers.set(
    "Content-Type",
    opts.mime || upstream?.headers.get("content-type") || "application/octet-stream",
  );
  headers.set(
    "Content-Disposition",
    contentDisposition(opts.name, opts.disposition ?? "attachment"),
  );
  // 声明支持 Range，客户端据此决定是否分段下载 / 断点续传
  headers.set("Accept-Ranges", "bytes");

  // 透传上游 ETag（真实 B2 返回 MD5 形态的 ETag）。
  // 客户端拿到它才能在续传时用 If-Range 声明「我要续的是这个版本」，
  // 服务端据此发现对象已被覆盖并回 412，避免拼出损坏的文件。
  const etag = upstream?.headers.get("etag");
  if (etag) headers.set("ETag", etag);

  // 私有资源：只允许浏览器自己缓存，禁止任何共享缓存存储
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  // Last-Modified 用**上游对象真实的 mtime**：它是 If-Range 日期形式的比较基准，
  // 必须是「对象变了就一定变」的那个信号（详见 resolveLastModified 的说明）。
  const lastModified = resolveLastModified(upstream);
  if (lastModified) headers.set("Last-Modified", lastModified);
  return headers;
}

/**
 * 归一化 ETag：去掉引号，便于比较。
 *
 * **弱标签（`W/"..."`）返回 null**：RFC 9110 的 If-Range 用的是**强比较**，
 * 弱标签永远不匹配。
 */
export function normalizeETag(etag: string | null | undefined): string | null {
  if (!etag) return null;
  let v = etag.trim();
  if (/^W\//i.test(v)) return null;
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  return v || null;
}

/**
 * 判断 `If-Range` 条件是否成立（RFC 9110 §13.1.5）。
 *
 * - **实体标签形式**（`"abc"`）：必须与当前表示的 ETag **强比较**相等；
 *   弱标签（`W/"..."`）永不匹配 → mismatch。
 * - **HTTP-date 形式**：日期不早于 Last-Modified 时成立。
 *
 * 贯穿全函数的判据只有一条：
 * **客户端声明了 If-Range，我们就必须能证明它手里那份仍然是最新的；
 * 证明不了，就不放行分段内容。**
 * 否则会把「旧版本的前半段」和「新版本的后半段」拼成一个长度对、
 * 内容错的文件——这正是本次要消灭的静默损坏。
 *
 * 返回：
 * - `absent`   —— 没有 If-Range，或 If-Range 的值非法（RFC 要求忽略
 *   无法解析的条件），不参与判断；
 * - `match`    —— 条件成立，可以正常返回分段；
 * - `mismatch` —— 条件不成立（或无从比较）：**必须回 412**。
 */
export function evaluateIfRange(
  ifRange: string | null | undefined,
  current: { etag?: string | null; lastModified?: Date | null },
): "absent" | "match" | "mismatch" {
  const raw = ifRange?.trim();
  if (!raw) return "absent";

  const looksLikeEtag = raw.startsWith('"') || /^W\//i.test(raw);
  if (looksLikeEtag) {
    const wanted = normalizeETag(raw);
    // 弱标签：If-Range 用的是强比较，弱标签永不成立。
    if (!wanted) return "mismatch";
    const have = normalizeETag(current.etag);
    // 服务端拿不到当前 ETag → 无从证明客户端那份仍然有效，
    // 按「条件不成立」处理，绝不冒险放行分段。
    if (!have) return "mismatch";
    return wanted === have ? "match" : "mismatch";
  }

  const when = Date.parse(raw);
  // 非法日期：RFC 要求「必须忽略无法解析的条件」，当没有 If-Range 处理。
  // 这属于客户端发错了头，不是版本冲突，回 412 会误导排查方向。
  if (Number.isNaN(when)) return "absent";
  if (!current.lastModified) return "mismatch";
  const modified = current.lastModified.getTime();
  // RFC 9110：If-Range 的日期**不早于** Last-Modified 时条件成立
  return when >= modified ? "match" : "mismatch";
}

/**
 * 构造 412 响应（If-Range 条件不成立）。
 *
 * 带上当前 ETag 与 Last-Modified，客户端据此知道该重新从零下载，
 * 以及「当前版本是什么时候的」。
 * 响应体为空：上游内容一律丢弃，一个字节都不许漏给客户端。
 */
export function rangePreconditionFailed(upstream?: Response | null): Response {
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const etag = upstream?.headers.get("etag");
  if (etag) headers.set("ETag", etag);
  const lastModified = resolveLastModified(upstream);
  if (lastModified) headers.set("Last-Modified", lastModified);
  return new Response(null, { status: 412, headers });
}

/**
 * If-Range 条件校验（各下载出口共用）。
 *
 * 场景：客户端下载到一半断线，续传时带上
 * `Range: bytes=N-` + `If-Range: "<上次拿到的 ETag>"`。
 * 若期间对象被覆盖（同名写、秒传共享 key、缩略图固定 key…），
 * ETag 变了 —— 这时**必须**回 412 让客户端重新下载，
 * 绝不能把两个版本拼在一起（那样得到的是一个「下载成功但打不开」的文件）。
 *
 * 实现要点：**不发额外的 HEAD**。同一次 Range GET 的上游响应里
 * 就带着当前 ETag，拿它和客户端的 If-Range 比对即可——
 * 多打一次 HEAD 只是多一次上游请求（当前官方计费口径下 Class B 免费，
 * 不产生 Class B 费用；但仍是无谓的往返，且会占用应用侧的事务计数）。
 * 详见 research/phase10-a-b2-static-analysis.md 第二节。
 *
 * @returns null 表示条件成立（继续正常返回）；否则是 412 响应。
 */
export function checkIfRange(
  req: Request,
  upstream: Response | null | undefined,
): Response | null {
  // 没有 Range 时 If-Range 无意义（RFC 9110 §13.1.5）
  if (!req.headers.get("range")) return null;

  // 日期形式必须与「对外声明的 Last-Modified」用**同一个值**比较，
  // 否则会出现「声明 A、拿 B 比」的自相矛盾。
  const advertised = resolveLastModified(upstream);
  const verdict = evaluateIfRange(req.headers.get("if-range"), {
    etag: upstream?.headers.get("etag"),
    lastModified: advertised ? new Date(advertised) : null,
  });
  if (verdict !== "mismatch") return null;

  // 条件不成立：上游内容一律丢弃，绝不能漏给客户端
  upstream?.body?.cancel().catch(() => {});
  return rangePreconditionFailed(upstream);
}

/**
 * 把 B2 的上游响应转成本次下载要返回的响应。
 *
 * 状态码：上游 206/416 必须原样透传，否则断点续传逻辑会被破坏。
 */
export function buildDownloadResponse(
  upstream: Response,
  opts: DownloadHeaderOptions,
): Response {
  const headers = commonDownloadHeaders(opts, upstream);

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);

  const status = upstream.status === 206 || upstream.status === 416 ? upstream.status : 200;
  // Content-Range 只在分段语义下才有意义
  if (status === 206 || status === 416) {
    const cr = upstream.headers.get("content-range");
    if (cr) headers.set("Content-Range", cr);
  }

  return new Response(upstream.body as ReadableStream, { status, headers });
}

/**
 * 构造 416 响应（Range 越界）。
 *
 * 优先用上游（B2）给出的 Content-Range：那是权威的总长度；
 * 上游没给才退回数据库记录的文件大小。
 */
export function rangeNotSatisfiable(totalSize: number, upstream?: Response | null): Response {
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
  });
  const upstreamRange = upstream?.headers.get("content-range");
  if (upstreamRange) {
    headers.set("Content-Range", upstreamRange);
  } else if (typeof totalSize === "number" && totalSize >= 0) {
    headers.set("Content-Range", `bytes */${totalSize}`);
  }
  return new Response(null, { status: 416, headers });
}

/**
 * 上游忽略了 Range（返回 200 + 全量内容）时的兜底裁剪。
 *
 * 为什么必须有这个兜底：真实 B2 对**未参与签名**的 Range 头
 * 一律返回 200 全量内容。如果把这种全量响应直接当作「这一段」
 * 回给客户端，客户端会把 N 份完整文件拼在一起，得到损坏的文件。
 * 所以这里自己按请求区间裁剪，保证「要哪一段就只给哪一段」。
 *
 * @returns 206 响应；区间无法满足时返回 null（调用方回 416）
 */
export async function buildRangeResponseFromFullBody(
  upstream: Response,
  range: string,
  totalSize: number,
  opts: DownloadHeaderOptions,
): Promise<Response | null> {
  const spec = parseRangeSpec(range, totalSize);
  if (!spec) return null;
  const body = upstream.body;
  if (!body) return null;

  const { start, end } = spec;
  const length = end - start + 1;
  const reader = body.getReader();
  let skipped = 0;
  let sent = 0;

  const sliced = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (sent >= length) {
          controller.close();
          reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          if (sent < length) {
            // 上游 body 提前结束：实际字节数少于 Content-Length 声称的字节数。
            // 此时正常 close() 会让客户端按 Content-Length 一直等，
            // 最后以 "terminated" 报错结束（下载失败）；
            // 而不校验 Content-Length 的客户端可能把半截分段写进文件。
            // 明确报错中断，比静默给出半截数据安全。
            controller.error(new Error("上游响应提前结束，分段不完整"));
          } else {
            controller.close();
          }
          return;
        }
        if (skipped < start) {
          const need = start - skipped;
          if (value.length <= need) {
            skipped += value.length;
            continue;
          }
          skipped = start;
          const rest = value.subarray(need);
          const take = Math.min(rest.length, length - sent);
          controller.enqueue(rest.subarray(0, take));
          sent += take;
          return;
        }
        const take = Math.min(value.length, length - sent);
        controller.enqueue(value.subarray(0, take));
        sent += take;
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  const headers = commonDownloadHeaders(opts, upstream);
  headers.set("Content-Length", String(length));
  headers.set("Content-Range", `bytes ${start}-${end}/${totalSize}`);
  return new Response(sliced, { status: 206, headers });
}

/**
 * 三处下载入口共用的「带 Range 的响应」构造。
 *
 * 决策顺序：
 * 1. 上游已经给了正确的分段（206）→ 原样透传；
 * 2. 上游忽略了 Range（200 + 全量）→ 自己裁剪出请求的那一段；
 * 3. **总长度未知** → 不裁剪，直接整段返回。
 *    宁可让客户端多下一次，也绝不能切出一个错误的区间——
 *    错误的区间会让客户端在续传时拼出损坏的文件。
 */
export async function buildRangeAwareResponse(
  upstream: Response,
  range: string | null | undefined,
  totalSize: number,
  opts: DownloadHeaderOptions,
): Promise<Response> {
  if (!range || upstream.status !== 200) {
    return buildDownloadResponse(upstream, opts);
  }

  const total = Number(upstream.headers.get("content-length") || totalSize || 0);
  if (total <= 0) {
    // 长度未知：无法可靠裁剪，整段返回
    return buildDownloadResponse(upstream, opts);
  }

  const sliced = await buildRangeResponseFromFullBody(upstream, range, total, opts);
  if (!sliced) {
    // 区间无法满足（越界）→ 416
    return rangeNotSatisfiable(total, upstream);
  }
  return sliced;
}
