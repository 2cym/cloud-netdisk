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

export async function startFakeS3(label: string): Promise<FakeS3> {
  const objects = new Map<string, StoredObject>();
  const requests: FakeS3["requests"] = [];
  const uploads = new Map<string, { bucket: string; key: string; parts: Map<number, Buffer> }>();
  const flags = { ignoreRange: false, failGet: null as { status: number; body?: string } | null };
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
      res.writeHead(status, headers);
      res.end(body ?? "");
    };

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
      const headers: Record<string, string> = {
        "Content-Type": obj.contentType,
        "Accept-Ranges": "bytes",
      };
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        const start = m && m[1] ? Number(m[1]) : 0;
        const end = m && m[2] ? Number(m[2]) : obj.body.length - 1;
        if (start >= obj.body.length) {
          send(416, "", { "Content-Range": `bytes */${obj.body.length}` });
          return;
        }
        const slice = obj.body.subarray(start, end + 1);
        headers["Content-Length"] = String(slice.length);
        headers["Content-Range"] = `bytes ${start}-${end}/${obj.body.length}`;
        send(206, req.method === "HEAD" ? undefined : slice, headers);
        return;
      }
      headers["Content-Length"] = String(obj.body.length);
      send(200, req.method === "HEAD" ? undefined : obj.body, headers);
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
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
