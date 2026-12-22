/**
 * 下载响应的公共工具。
 *
 * 抽出这里的唯一原因：主下载口、分享下载口、开放下载口三处的
 * Range / 状态码 / 缓存头必须**完全一致**，否则用户会遇到
 * 「有的链接能断点续传、有的不能」这种难以排查的问题。
 *
 * 关键语义：
 * 1. Range 透传：B2 返回 206 就转发 206，并带上 Content-Range；
 *    越界返回 416，同样转发（B2 语义）。
 * 2. 缓存：文件是私有的，绝不能让 CDN / 共享缓存把 A 的文件给 B。
 *    一律 `private`，且不允许被中间缓存存储。
 * 3. 完整性：Content-Length 必须与实际字节数一致，
 *    否则断点续传会拼出损坏的文件。
 */

/** 生成 Content-Disposition，兼容非 ASCII 文件名 */
export function contentDisposition(name: string, mode: "attachment" | "inline" = "attachment") {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name);
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * 把 B2 的上游响应转成本次下载要返回的响应。
 *
 * @param upstream   B2 的原始响应（已带或不带 Range）
 * @param name       文件名（用于 Content-Disposition）
 * @param mime       期望的 Content-Type
 * @param status     期望的状态码；B2 返回 206 时会自动改用 206
 * @param disposition attachment / inline
 */
export function buildDownloadResponse(
  upstream: Response,
  opts: {
    name: string;
    mime?: string | null;
    status?: number;
    disposition?: "attachment" | "inline";
    lastModified?: Date | null;
  },
): Response {
  const disposition = opts.disposition ?? "attachment";
  const headers = new Headers();

  headers.set(
    "Content-Type",
    opts.mime || upstream.headers.get("content-type") || "application/octet-stream",
  );
  headers.set("Content-Disposition", contentDisposition(opts.name, disposition));
  // 声明支持 Range，客户端据此决定是否分段下载 / 断点续传
  headers.set("Accept-Ranges", "bytes");

  // 私有资源：只允许浏览器自己缓存，禁止任何共享缓存存储
  headers.set("Cache-Control", "private, no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  if (opts.lastModified) {
    headers.set("Last-Modified", opts.lastModified.toUTCString());
  }

  const len = upstream.headers.get("content-length");
  if (len) headers.set("Content-Length", len);
  const cr = upstream.headers.get("content-range");
  if (cr) headers.set("Content-Range", cr);

  // 状态码：上游 206/416 必须原样透传，否则断点续传逻辑会被破坏
  const status = upstream.status === 206 || upstream.status === 416 ? upstream.status : (opts.status ?? 200);

  return new Response(upstream.body as ReadableStream, { status, headers });
}

/**
 * 构造 416 响应（Range 越界）。
 * 必须带上总长度，否则客户端无法判断文件总长。
 */
export function rangeNotSatisfiable(totalSize: number | null | undefined): Response {
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
  });
  if (typeof totalSize === "number" && totalSize >= 0) {
    headers.set("Content-Range", `bytes */${totalSize}`);
  }
  return new Response(null, { status: 416, headers });
}

/**
 * 判断请求是否带 Range。
 * 只认 `bytes=` 前缀；其它范围单位（多部分范围）不支持，直接忽略。
 */
export function parseRangeHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const m = /^bytes=/i.exec(header.trim());
  if (!m) return null;
  return header.trim();
}
