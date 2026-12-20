export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb, type Env } from "@/lib/db";
import { createAuth } from "@/lib/auth";
import { pickStorageForWrite } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";

const MAX_SIZE = 10 * 1024 * 1024; // 10MB

/**
 * 上传自定义壁纸。
 * 存储路径：wallpapers/<userId>/<uuid>，不写入 D1 files 表（壁纸不是用户文件）。
 * 返回 /api/wallpaper/img?key=...&node=... 供 CSS background-image 直接引用。
 *
 * node 参数是必需的：壁纸对象同样落在某个存储节点上，读的时候必须知道是哪个节点，
 * 否则无法保证从正确的桶里取回。
 */
export async function POST(req: Request) {
  try {
    const { env } = await getCloudflareContext({ async: true });
    const e = env as unknown as Env;

    const { auth } = createAuth(e);
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    const userId = session.user.id;

    const formData = await req.formData();
    const file = formData.get("file");
    if (!file || !(file instanceof File)) {
      return NextResponse.json({ error: "no_file" }, { status: 400 });
    }
    if (!file.type.startsWith("image/")) {
      return NextResponse.json({ error: "not_image" }, { status: 400 });
    }
    if (file.size > MAX_SIZE) {
      return NextResponse.json({ error: "too_large" }, { status: 413 });
    }

    const key = `wallpapers/${userId}/${crypto.randomUUID()}`;
    const db = getDb(e);
    // 壁纸也走节点体系：写入启用节点，并把节点 id 带回给读取端
    const target = await pickStorageForWrite(db, e);
    await target.storage.put(key, file.stream(), file.type, file.size);

    const url =
      `/api/wallpaper/img?key=${encodeURIComponent(key)}` +
      (target.nodeId ? `&node=${encodeURIComponent(target.nodeId)}` : "");
    return NextResponse.json({ url, key, nodeId: target.nodeId }, { status: 201 });
  } catch (err: any) {
    console.error("Wallpaper upload error:", err);
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    return NextResponse.json(
      { error: err?.message || "upload_failed" },
      { status: 500 },
    );
  }
}
