import { AwsClient } from "aws4fetch";

export type StorageNodeLike = {
  endpoint: string;
  region: string;
  accessKey: string;
  secretKey: string;
  bucketName: string;
  /**
   * 是否为默认节点（新建文件优先落到它）。
   * S3 客户端本身不使用该字段，只是让「节点 → 存储客户端」这条链路上
   * 不必丢掉默认节点标记（策略层需要它判定写入落点）。
   */
  isDefault?: boolean;
};

export function storageKey(userId: string, fileId: string, name: string) {
  const safe = name.replace(/[^\w.\-]+/g, "_");
  return `users/${userId}/${fileId}/${safe}`;
}

/**
 * 创建 S3 存储客户端。
 * 优先使用 node（多节点），未传 node 时回退到 env / process.env 里的 B2 变量（老数据/单节点兜底）。
 */
export function createStorage(node?: StorageNodeLike | null, env: any = {}) {
  let endpoint = "";
  let region = "us-west-004";
  let accessKey = "";
  let secretKey = "";
  let bucketName = "";

  if (node) {
    endpoint = node.endpoint.replace(/\/+$/, "");
    region = node.region || "us-west-004";
    accessKey = node.accessKey;
    secretKey = node.secretKey;
    bucketName = node.bucketName;
  } else {
    endpoint = (env?.B2_ENDPOINT || process.env.B2_ENDPOINT || "").replace(/\/+$/, "");
    region = env?.B2_REGION || process.env.B2_REGION || "us-west-004";
    accessKey = env?.B2_ACCESS_KEY_ID || process.env.B2_ACCESS_KEY_ID || "";
    secretKey = env?.B2_SECRET_ACCESS_KEY || process.env.B2_SECRET_ACCESS_KEY || "";
    bucketName = env?.B2_BUCKET_NAME || process.env.B2_BUCKET_NAME || "";
  }

  // endpoint / key / bucket 缺一不可：bucket 为空会拼出 `endpoint/` 这样的错误 URL，
  // 请求会落到错误的路径上（而不是明确失败），属于最危险的静默错误。
  if (!endpoint || !accessKey || !secretKey || !bucketName) {
    throw new Error("存储节点配置缺失！");
  }

  const aws = new AwsClient({
    accessKeyId: accessKey,
    secretAccessKey: secretKey,
    region,
    service: "s3",
  });

  const bucketUrl = `${endpoint}/${bucketName}`;

  return {
    bucket: bucketName,
    // 暴露 endpoint / region，便于排查「文件跑到别的桶里」这类多节点问题
    endpoint,
    region,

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
      if (!res.ok) {
        // 保留上游状态码：调用方要区分「对象不存在(404)」与
        // 「配额触顶(403) / 上游故障(5xx)」，不能一律当成不存在。
        return {
          body: null,
          contentType: "",
          contentLength: 0,
          status: res.status,
          etag: null,
        };
      }
      return {
        body: res.body as ReadableStream,
        contentType: res.headers.get("content-type") || "application/octet-stream",
        contentLength: Number(res.headers.get("content-length") || 0),
        status: res.status,
        // 透传上游 ETag：调用方据此做条件请求（If-Range / 缓存重验证）
        etag: res.headers.get("etag"),
      };
    },

    /**
     * 取对象原始响应（支持 Range 透传）。
     * 预览接口需要完整拿到 200/206/416 状态与 Content-Range 头，
     * 因此直接返回底层 Response，由调用方决定如何透传。
     *
     * **Range 必须参与签名**：真实 B2 对未参与签名的 Range 头
     * 一律返回 200 + 全量内容（实测：预签名 URL 的 SignedHeaders
     * 只有 host，带 Range 仍是 200 全量），分段下载会退化成
     * 「重复下载整文件 N 次」，断点续传随之失效。
     * aws4fetch 默认把 range 放进 UNSIGNABLE_HEADERS（不签名），
     * 这里用 allHeaders 让 Range 进入 SignedHeaders，B2 才会真正分段。
     */
    async getObject(key: string, range?: string | null) {
      const url = `${bucketUrl}/${key}`;
      const headers: Record<string, string> = {};
      if (range) headers["Range"] = range;
      return aws.fetch(url, {
        method: "GET",
        headers,
        ...(range ? { aws: { allHeaders: true } } : {}),
      });
    },

    /**
     * 生成 B2 预签名直传 URL（S3 兼容查询签名）。
     *
     * 用途：让浏览器直接从 B2 拉数据，数据不再经过 Worker 中转，
     * 既省掉 Worker 出站流量与 CPU，也让客户端能真正使用 HTTP Range 断点续传。
     *
     * 安全边界：
     * - URL 只在服务端鉴权通过后签发，且带有效期（默认 600 秒）；
     * - 只签发 GET（读），不签发 PUT/DELETE，写入路径一律走服务端代理；
     * - 签发时固定对象 key 与桶，不可被参数篡改指向别的对象；
     * - 有效期上限 7 天，超出的请求会被**收紧**到 7 天，不给「永久链接」留口子。
     *
     * @param key           对象 key
     * @param expiresInSeconds 签名有效期（秒）
     * @param overrides     响应头覆盖。直传时最终响应由 B2 产生，
     *                       必须由 B2 带上 Content-Disposition（文件名）与
     *                       Content-Type：否则浏览器会把 URL 末段当文件名
     *                       （对象 key 里的中文名已被 storageKey 洗成 "_"），
     *                       且 text/plain、text/html 会被内联渲染而不是下载。
     */
    async presignGet(
      key: string,
      expiresInSeconds = 600,
      overrides?: { contentDisposition?: string; contentType?: string },
    ) {
      const expires = Math.min(Math.max(1, Math.floor(expiresInSeconds)), 7 * 24 * 3600);
      // 先把 X-Amz-Expires 写进 query，再一次性完成查询签名
      // （签名覆盖 query，改动 query 必须重新签，所以只签一次）。
      const target = new URL(`${bucketUrl}/${key}`);
      target.searchParams.set("X-Amz-Expires", String(expires));
      if (overrides?.contentDisposition) {
        target.searchParams.set("response-content-disposition", overrides.contentDisposition);
      }
      if (overrides?.contentType) {
        target.searchParams.set("response-content-type", overrides.contentType);
      }
      // 直传的最终响应由 B2 产生：缓存控制也必须由 B2 带。
      // B2 默认**不带** Cache-Control（2021-09-08 之后创建的桶），
      // 而没有 Cache-Control 的响应会被 Cloudflare / 浏览器按 RFC 9111 的
      // 启发式新鲜度判断是否可缓存 —— 私有文件可能被共享缓存留存。
      // response-cache-control 是 B2 官方 S3 兼容 API 列出的参数（实测生效）。
      target.searchParams.set("response-cache-control", "private, no-store");
      const signed = await aws.sign(
        { toString: () => target.toString() },
        {
          method: "GET",
          // S3 预签名走查询签名：不带 body，签名头只含 host
          aws: { signQuery: true, service: "s3" },
        },
      );
      // URLSearchParams 用的是表单编码：空格会变成 "+"。
      // 但 SigV4 的 canonical query 按 RFC3986 计算（空格是 %20），
      // 服务端若按 RFC3986 解码（"+" 是字面加号）就会算出不同的
      // canonical query，导致 403 SignatureDoesNotMatch。
      // 签名覆盖的是**解码后**的值，所以把最终 URL 里的 "+" 换回 "%20"，
      // 两种解码语义下都成立。
      // （值里的字面加号本来就编码成 %2B，不会被误改。）
      return signed.url.replace(/\+/g, "%20");
    },

    async remove(key: string) {
      const url = `${bucketUrl}/${key}`;
      const res = await aws.fetch(url, { method: "DELETE" });
      if (!res.ok) throw new Error(`删除失败: ${res.status}`);
      return res;
    },

    /**
     * 服务端极速复制（S3 CopyObject）。
     * 数据全程不经过 Worker：只下发一条带 x-amz-copy-source 的 PUT，
     * B2 内部完成对象复制，适用于任意大小文件。
     */
    async copyObject(sourceKey: string, destKey: string) {
      const url = `${bucketUrl}/${destKey}`;
      const encodedSource = `/${bucketName}/${sourceKey
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/")}`;

      const res = await aws.fetch(url, {
        method: "PUT",
        headers: { "x-amz-copy-source": encodedSource },
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`复制对象失败: ${res.status} ${detail}`);
      }
      return res;
    },
  };
}

export type Storage = ReturnType<typeof createStorage>;