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