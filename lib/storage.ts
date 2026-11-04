import { AwsClient } from "aws4fetch";

export function storageKey(userId: string, fileId: string, name: string) {
  const safe = name.replace(/[^\w.\-]+/g, "_");
  return `users/${userId}/${fileId}/${safe}`;
}

export function createStorage(env: any = {}) {
  const b2Endpoint = (env?.B2_ENDPOINT || process.env.B2_ENDPOINT || "").replace(/\/+$/, "");
  const b2Region = env?.B2_REGION || process.env.B2_REGION || "us-west-004";
  const b2AccessKey = env?.B2_ACCESS_KEY_ID || process.env.B2_ACCESS_KEY_ID || "";
  const b2SecretKey = env?.B2_SECRET_ACCESS_KEY || process.env.B2_SECRET_ACCESS_KEY || "";
  const b2BucketName = env?.B2_BUCKET_NAME || process.env.B2_BUCKET_NAME || "";

  if (!b2Endpoint || !b2AccessKey) {
    throw new Error("B2 环境变量缺失！");
  }

  const aws = new AwsClient({
    accessKeyId: b2AccessKey,
    secretAccessKey: b2SecretKey,
    region: b2Region,
    service: "s3",
  });

  const bucketUrl = `${b2Endpoint}/${b2BucketName}`;

  return {
    bucket: b2BucketName,

    async put(key: string, body: ReadableStream, contentType: string, size?: number) {
      const url = `${bucketUrl}/${key}`;
      const headers: Record<string, string> = { "Content-Type": contentType };
      if (size) headers["Content-Length"] = size.toString();
      
      const res = await aws.fetch(url, {
        method: "PUT",
        headers,
        body,
        // @ts-ignore
        duplex: "half",
      });
      if (!res.ok) throw new Error(`上传失败: ${res.status} ${await res.text()}`);
      return res;
    },

    // 分片上传：初始化，POST ?uploads，返回 UploadId
    async createMultipartUpload(key: string, contentType: string) {
      const url = `${bucketUrl}/${key}?uploads`;
      const res = await aws.fetch(url, {
        method: "POST",
        headers: { "Content-Type": contentType },
      });
      if (!res.ok) throw new Error(`初始化分片失败: ${res.status} ${await res.text()}`);
      const xml = await res.text();
      const m = xml.match(/<UploadId>([^<]+)<\/UploadId>/);
      if (!m) throw new Error("初始化分片失败: 响应缺少 UploadId");
      return m[1];
    },

    // 分片上传：上传单块，body 为已读进内存的 ArrayBuffer，必须显式携带 Content-Length，返回 ETag
    async uploadPart(key: string, uploadId: string, partNumber: number, buffer: ArrayBuffer, size: number) {
      const url = `${bucketUrl}/${key}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`;
      // B2 流式 PUT 必须显式携带 Content-Length，缺失直接拒绝（411 MissingContentLength）
      const headers: Record<string, string> = {
        "Content-Length": String(size),
        "Content-Type": "application/octet-stream",
      };
      const res = await aws.fetch(url, {
        method: "PUT",
        headers,
        body: buffer,
      });
      if (!res.ok) {
        // 输出完整响应体，便于 CF 日志定位 B2 具体报错（如 411 MissingContentLength）
        const text = await res.text();
        console.error(`Multipart part B2 error: ${res.status} ${res.statusText} | url=${url} | body=${text}`);
        throw new Error(`上传分片失败: ${res.status} ${text}`);
      }
      const etag = res.headers.get("etag") || "";
      return { etag: etag.replace(/"/g, "") };
    },

    // 分片上传：合并，POST ?uploadId=xxx，body 为 S3 CompleteMultipartUpload XML
    async completeMultipartUpload(key: string, uploadId: string, parts: { PartNumber: number; ETag: string }[]) {
      const url = `${bucketUrl}/${key}?uploadId=${encodeURIComponent(uploadId)}`;
      const xmlParts = parts
        .map((p) => `<Part><PartNumber>${p.PartNumber}</PartNumber><ETag>${p.ETag}</ETag></Part>`)
        .join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${xmlParts}</CompleteMultipartUpload>`;
      const res = await aws.fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/xml" },
        body: xml,
      });
      if (!res.ok) throw new Error(`合并分片失败: ${res.status} ${await res.text()}`);
      return res;
    },

    // 分片上传：中止（取消时清理）
    async abortMultipartUpload(key: string, uploadId: string) {
      const url = `${bucketUrl}/${key}?uploadId=${encodeURIComponent(uploadId)}`;
      const res = await aws.fetch(url, { method: "DELETE" });
      if (!res.ok) throw new Error(`中止分片失败: ${res.status}`);
      return res;
    },

    async getStream(key: string) {
      const url = `${bucketUrl}/${key}`;
      const res = await aws.fetch(url, { method: "GET" });
      if (!res.ok) return null;
      return {
        body: res.body as ReadableStream,
        contentType: res.headers.get("content-type") || "application/octet-stream",
        contentLength: Number(res.headers.get("content-length") || 0),
      };
    },

    async head(key: string) {
      const url = `${bucketUrl}/${key}`;
      const res = await aws.fetch(url, { method: "HEAD" });
      if (!res.ok) return null;
      return res;
    },

    async remove(key: string) {
      const url = `${bucketUrl}/${key}`;
      const res = await aws.fetch(url, { method: "DELETE" });
      if (!res.ok) throw new Error(`删除失败: ${res.status}`);
      return res;
    },
  };
}

export type Storage = ReturnType<typeof createStorage>;