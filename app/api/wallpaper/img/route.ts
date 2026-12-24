export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { classifyUpstreamFailure } from "@/lib/upstream-error";

/**
 * 按 key 从对应存储节点流式读取壁纸图片。
 * 不要求登录（key 含随机 UUID，不可猜测），但校验 key 必须以 wallpapers/ 开头。
 * 浏览器对 CSS background-image 发起的同源 GET 会自动携带 cookie，故即使加 auth 也无妨，
 * 这里选择免 auth 以避免壁纸在页面渲染初期因 session 校验延迟而闪烁。
 *
 * node 参数指向写入时的存储节点；缺失时按历史数据走环境变量兜底桶（兼容旧壁纸链接）。
 */
export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const key = url.searchParams.get("key");
    const nodeId = url.searchParams.get("node");
    if (!key || !key.startsWith("wallpapers/")) {
      return NextResponse.json({ error: "invalid_key" }, { status: 400 });
    }

    const { env } = await getCloudflareContext({ async: true });
    const e = env as unknown as Env;
    const db = getDb(e);

    let storage;
    try {
      storage = await getStorageForNode(db, e, nodeId);
    } catch (err) {
      const resp = storageErrorResponse(err);
      if (resp) return resp;
      throw err;
    }

    const obj = await storage.getStream(key);
    if (!obj || !obj.body) {
      // 对象不存在 → 404；上游拒绝（配额触顶）/故障 → 5xx，
      // 不能一律报「不存在」。
      const failure = classifyUpstreamFailure(obj?.status ?? 404);
      return NextResponse.json(
        {
          error: failure.error,
          message: failure.message,
          reason: failure.reason,
          upstreamStatus: failure.upstreamStatus,
        },
        { status: failure.status },
      );
    }

    const headers = new Headers();
    headers.set(
      "Content-Type",
      obj.contentType || "application/octet-stream",
    );
    // 透传上游 ETag：壁纸可被同 key 覆盖，客户端据此判断缓存是否过期
    if (obj.etag) headers.set("ETag", obj.etag);
    // 壁纸不变，缓存一天
    headers.set("Cache-Control", "public, max-age=86400");
    return new Response(obj.body as ReadableStream, { headers });
  } catch {
    return NextResponse.json({ error: "internal_error" }, { status: 500 });
  }
}
