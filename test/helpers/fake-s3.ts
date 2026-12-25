import http from "node:http";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

/**
 * 极简 S3 兼容假服务，用于多节点端到端测试。
 *
 * 每个实例代表一个「存储节点」：独立的 endpoint + 独立的桶空间。
 * 测试因此可以断言：文件只存在于它所属的那个节点里，
 * 而不是被悄悄写到了默认桶 / 其它节点。
 */

export type StoredObject = {
  body: Buffer;
  contentType: string;
  /** 对象的最后修改时间（用于 Last-Modified 头） */
  lastModified?: Date;
};

export type FakeS3 = {
  url: string;
  objects: Map<string, StoredObject>;
  /** 记录所有收到的请求，便于断言"请求打到了哪个节点" */
  requests: {
    method: string;
    key: string;
    bucket: string;
    /** 客户端请求里带了 Range 头 */
    rangeRequested: boolean;
    /** Range 是否被采纳（真实 B2：Range 必须参与签名才会被采纳） */
    rangeHonored: boolean;
  }[];
  /**
   * 强制忽略 Range（即使已签名）。
   * 用于复刻「B2 忽略 Range → 返回 200 全量」的场景，
   * 验证服务端自己裁剪分段的兜底逻辑。
   */
  ignoreRange: boolean;
  /**
   * 让后续 GET/HEAD 直接返回指定错误（复刻上游 403 配额触顶 / 5xx 故障）。
   * null = 正常行为。
   */
  failGet: { status: number; body?: string } | null;
  /**
   * 只写回前 N 个字节，但 Content-Length 仍声称完整长度。
   * 用于复刻「上游 body 提前结束」，验证服务端不会把半截分段当成完整分段发给客户端。
   */
  truncateTo: number | null;
  close: () => Promise<void>;
};

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function md5(buf: Buffer) {
  return crypto.createHash("md5").update(buf).digest("hex");
}

/** 对象未指定 lastModified 时的默认值（固定值，便于断言） */
const DEFAULT_MTIME = new Date("2026-01-01T00:00:00.000Z");

export async function startFakeS3(label: string): Promise<FakeS3> {
  const objects = new Map<string, StoredObject>();
  const requests: FakeS3["requests"] = [];
  const uploads = new Map<string, { bucket: string; key: string; parts: Map<number, Buffer> }>();
  const flags = {
    ignoreRange: false,
    failGet: null as { status: number; body?: string } | null,
    truncateTo: null as number | null,
  };
  let uploadSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/").filter(Boolean);
    const bucket = decodeURIComponent(segments[0] ?? "");
    const key = segments.slice(1).map(decodeURIComponent).join("/");

    // 复刻真实 B2 的关键行为：**Range 必须参与签名才会被采纳**。
    // 实测（真实 B2）：预签名 URL 的 SignedHeaders 只有 host，
    // 此时即使带上 Range 头，B2 也返回 200 + 全量内容，
    // 分段下载会退化成「重复下载整文件 N 次」。
    // 这里按同一规则判定，让测试能在 B2 行为变化时立刻报警，
    // 而不是被一个「什么都返回 206」的假服务掩盖。
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const signedMatch = /SignedHeaders=([^,]+)/.exec(authHeader);
    const signedHeaders = signedMatch ? signedMatch[1].split(";").map((h) => h.trim()) : [];
    const rangeRequested = typeof req.headers.range === "string" ? req.headers.range : "";
    const rangeHonored =
      Boolean(rangeRequested) && signedHeaders.includes("range") && !flags.ignoreRange;

    requests.push({
      method: req.method ?? "GET",
      key,
      bucket,
      rangeRequested: Boolean(rangeRequested),
      rangeHonored,
    });

    const send = (status: number, body?: string | Buffer, headers: Record<string, string> = {}) => {
      const socket = res.socket;
      res.writeHead(status, headers);
      if (body === undefined) {
        // HEAD：声明 Content-Length 但没有 body，这是合法的，不能断链
        res.end();
        return;
      }
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      if (buf.length === 0) {
        res.end();
        return;
      }
      res.write(buf, () => {
        // 声明的长度大于实际写出的字节数 = 复刻「上游连接中断 / 响应被截断」。
        // 必须主动断开连接：否则客户端会一直等剩下的字节，
        // 直到服务器的 keep-alive 超时（默认 5 秒）才报错。
        const declared = Number(headers["Content-Length"] ?? NaN);
        if (Number.isFinite(declared) && declared > buf.length) {
          socket?.destroy();
        } else {
          res.end();
        }
      });
    };

    /**
     * 响应体（可注入「提前结束」）。
     * Content-Length 仍声称完整长度，body 却只写一部分——
     * 用来复刻上游连接中断/截断，验证服务端不会把半截分段当成完整分段。
     */
    const bodyToSend = (buf: Buffer): Buffer =>
      flags.truncateTo === null ? buf : buf.subarray(0, flags.truncateTo);

    // ---- 分片上传：初始化 ----
    if (req.method === "POST" && url.searchParams.has("uploads")) {
      uploadSeq += 1;
      const uploadId = `upload-${label}-${uploadSeq}`;
      uploads.set(uploadId, { bucket, key, parts: new Map() });
      send(
        200,
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        { "Content-Type": "application/xml" },
      );
      return;
    }

    // ---- 分片上传：上传分片 ----
    if (req.method === "PUT" && url.searchParams.has("partNumber")) {
      const uploadId = url.searchParams.get("uploadId") ?? "";
      const partNumber = Number(url.searchParams.get("partNumber"));
      const session = uploads.get(uploadId);
      if (!session) {
        send(404, "NoSuchUpload");
        return;
      }
      const body = await readBody(req);
      session.parts.set(partNumber, body);
      send(200, "", { ETag: `"${md5(body)}"` });
      return;
    }

    // ---- 分片上传：合并 ----
    if (req.method === "POST" && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId") ?? "";
      const session = uploads.get(uploadId);
      if (!session) {
        send(404, "NoSuchUpload");
        return;
      }
      const body = await readBody(req);
      const xml = body.toString("utf8");
      const parts = [...xml.matchAll(/<Part>(\s*<PartNumber>(\d+)<\/PartNumber>\s*<ETag>(.*?)<\/ETag>\s*<\/Part>)/g)]
        .map((m) => ({ n: Number(m[2]), etag: m[3] }))
        .sort((a, b) => a.n - b.n);
      const merged = Buffer.concat(parts.map((p) => session.parts.get(p.n) ?? Buffer.alloc(0)));
      objects.set(`${session.bucket}/${session.key}`, {
        body: merged,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
        lastModified: new Date(),
      });
      uploads.delete(uploadId);
      send(
        200,
        `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${session.bucket}</Bucket><Key>${session.key}</Key><ETag>"${md5(merged)}"</ETag></CompleteMultipartUploadResult>`,
        { "Content-Type": "application/xml" },
      );
      return;
    }

    // ---- 分片上传：中止 ----
    if (req.method === "DELETE" && url.searchParams.has("uploadId")) {
      const uploadId = url.searchParams.get("uploadId") ?? "";
      uploads.delete(uploadId);
      send(204);
      return;
    }

    // ---- PUT 对象 / 服务端复制 ----
    if (req.method === "PUT") {
      const copySource = req.headers["x-amz-copy-source"];
      if (typeof copySource === "string" && copySource) {
        const decoded = decodeURIComponent(copySource).replace(/^\//, "");
        const src = objects.get(decoded);
        if (!src) {
          send(404, "NoSuchKey");
          return;
        }
        objects.set(`${bucket}/${key}`, { ...src });
        send(200, `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>"${md5(src.body)}"</ETag></CopyObjectResult>`, {
          "Content-Type": "application/xml",
        });
        return;
      }
      const body = await readBody(req);
      objects.set(`${bucket}/${key}`, {
        body,
        contentType: req.headers["content-type"] ?? "application/octet-stream",
        // 真实 B2：写入即更新对象的最后修改时间。
        // 这条很关键——If-Range 的日期形式正是靠它发现「对象已被覆盖」。
        lastModified: new Date(),
      });
      send(200, "", { ETag: `"${md5(body)}"` });
      return;
    }

    // ---- GET 对象（支持 Range） ----
    if (req.method === "GET" || req.method === "HEAD") {
      // 上游故障注入：模拟「B2 因配额触顶返回 403」或「上游 5xx」。
      // 必须发生在对象查找之前——真实 B2 拒绝读取时根本不会去看对象。
      if (flags.failGet) {
        const { status, body } = flags.failGet;
        send(status, body ?? "", { "Content-Type": "application/xml" });
        return;
      }
      const obj = objects.get(`${bucket}/${key}`);
      if (!obj) {
        send(404, "NoSuchKey");
        return;
      }
      const range = rangeHonored ? rangeRequested : "";
      const total = obj.body.length;
      const headers: Record<string, string> = {
        "Content-Type": obj.contentType,
        "Accept-Ranges": "bytes",
        // 真实 B2 会返回 ETag（MD5 形态）与 Last-Modified。
        // 客户端据此用 If-Range 判断「对象是不是已经换了版本」。
        ETag: `"${md5(obj.body)}"`,
        "Last-Modified": (obj.lastModified ?? DEFAULT_MTIME).toUTCString(),
      };
      // 响应头覆盖参数：直传 URL 里带的 response-content-*，
      // 真实 B2 会按 query 覆盖响应头（实测生效）。
      const contentDisposition = url.searchParams.get("response-content-disposition");
      if (contentDisposition) headers["Content-Disposition"] = contentDisposition;
      const contentType = url.searchParams.get("response-content-type");
      if (contentType) headers["Content-Type"] = contentType;
      // response-cache-control 是 B2 官方列出的覆盖参数（实测生效）：
      // 直传时由它决定最终响应的缓存策略。
      const cacheControl = url.searchParams.get("response-cache-control");
      if (cacheControl) headers["Cache-Control"] = cacheControl;

      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        const startRaw = m?.[1] ?? "";
        const endRaw = m?.[2] ?? "";
        let start: number;
        let end: number;
        if (startRaw === "") {
          // 后缀区间 bytes=-N：文件的**最后 N 字节**（标准语义）。
          // 早期实现把它当成「开头 N 字节」，会把错误期望写进用例。
          const n = Number(endRaw);
          start = Math.max(0, total - (Number.isFinite(n) ? n : 0));
          end = total - 1;
        } else {
          start = Number(startRaw);
          end = endRaw === "" ? total - 1 : Number(endRaw);
        }

        if (start >= total) {
          // 越界：**真实 B2 返回 200 + 全量内容**（不是 416）。
          // 416 必须由服务端自己合成——这条路径曾经零覆盖。
          headers["Content-Length"] = String(total);
          send(200, req.method === "HEAD" ? undefined : bodyToSend(obj.body), headers);
          return;
        }

        end = Math.min(end, total - 1);
        const slice = obj.body.subarray(start, end + 1);
        headers["Content-Length"] = String(slice.length);
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        // 分段响应同样允许注入「body 提前结束」：
        // 上游可能在 206 里只写回一部分字节就断链，客户端必须能识别出来。
        send(206, req.method === "HEAD" ? undefined : bodyToSend(slice), headers);
        return;
      }
      headers["Content-Length"] = String(total);
      send(200, req.method === "HEAD" ? undefined : bodyToSend(obj.body), headers);
      return;
    }

    // ---- DELETE 对象 ----
    if (req.method === "DELETE") {
      objects.delete(`${bucket}/${key}`);
      send(204);
      return;
    }

    send(405, "Method Not Allowed");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    requests,
    get ignoreRange() {
      return flags.ignoreRange;
    },
    set ignoreRange(v: boolean) {
      flags.ignoreRange = v;
    },
    get failGet() {
      return flags.failGet;
    },
    set failGet(v: { status: number; body?: string } | null) {
      flags.failGet = v;
    },
    get truncateTo() {
      return flags.truncateTo;
    },
    set truncateTo(v: number | null) {
      flags.truncateTo = v;
    },
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
