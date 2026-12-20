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
  requests: { method: string; key: string; bucket: string }[];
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
  let uploadSeq = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const segments = url.pathname.split("/").filter(Boolean);
    const bucket = decodeURIComponent(segments[0] ?? "");
    const key = segments.slice(1).map(decodeURIComponent).join("/");
    requests.push({ method: req.method ?? "GET", key, bucket });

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
      const obj = objects.get(`${bucket}/${key}`);
      if (!obj) {
        send(404, "NoSuchKey");
        return;
      }
      const range = req.headers.range;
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
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
