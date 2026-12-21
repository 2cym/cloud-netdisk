import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { checkQuota } from "@/lib/quota";
import { getNodeById } from "@/lib/storage-nodes";

export const runtime = "nodejs";

const HASH_RE = /^[a-f0-9]{64}$/;

/**
 * 秒传校验：前端先提交 hash + 文件元信息。
 * 命中同 hash 的既有对象时，仅为当前用户插入一条指向同一 B2 key 的新记录，
 * 不产生任何网络上传；未命中则返回 exists:false，由前端继续正常上传流程。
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

    const body = (await req.json().catch(() => null)) as {
      hash?: string;
      name?: string;
      size?: number;
      mime?: string;
      parentId?: string | null;
    } | null;

    const hash = String(body?.hash ?? "").trim().toLowerCase();
    const name = String(body?.name ?? "").trim();
    const parentId = body?.parentId ?? null;

    if (!HASH_RE.test(hash)) {
      return NextResponse.json({ error: "invalid_hash" }, { status: 400 });
    }
    if (!name) {
      return NextResponse.json({ error: "name_required" }, { status: 400 });
    }

    const userId = session.user.id;
    const db = getDb(e);

    // 1. 同目录重名检查（与普通上传保持一致的语义）
    const dup = await db
      .select({ id: files.id })
      .from(files)
      .where(
        parentId
          ? and(
              eq(files.userId, userId),
              eq(files.parentId, parentId),
              eq(files.name, name),
            )
          : and(
              eq(files.userId, userId),
              isNull(files.parentId),
              eq(files.name, name),
            ),
      )
      .get();
    if (dup) {
      return NextResponse.json({ error: "name_exists" }, { status: 409 });
    }

    // 2. 查找可复用的物理对象：任意用户的未删除文件，且具备 B2 key
    const source = await db
      .select()
      .from(files)
      .where(
        and(
          eq(files.hash, hash),
          eq(files.isDeleted, false),
          eq(files.isFolder, false),
          isNotNull(files.r2Key),
        ),
      )
      .get();

    if (!source || !source.r2Key) {
      return NextResponse.json({ exists: false });
    }

    // 3.1 源文件所属节点必须仍然存在。
    // 秒传会沿用源对象的 key 与 nodeId；若源文件的节点已不存在（历史脏数据），
    // 继承出来的 nodeId 就是悬空引用，之后下载必然失败。
    // 这种情况下放弃秒传，走正常上传流程。
    if (source.nodeId) {
      const node = await getNodeById(db, source.nodeId);
      if (!node) {
        return NextResponse.json({ exists: false });
      }
    }

    // 3. 秒传同样占用配额：主管理员豁免，普通用户按源文件大小计费
    const size = Number.isFinite(Number(body?.size)) && Number(body?.size) > 0
      ? Number(body?.size)
      : source.size;

    const quota = await checkQuota(db, userId, session.user.email, size);
    if (!quota.ok) {
      return NextResponse.json(
        { error: "存储配额不足", used: quota.used, quota: quota.quota },
        { status: 403 },
      );
    }

    // 4. 直接插入指向同一对象的记录（不复制 B2 数据）
    const id = crypto.randomUUID();
    const now = new Date();
    await db.insert(files).values({
      id,
      userId,
      parentId,
      name,
      isFolder: false,
      size: source.size,
      mime: body?.mime || source.mime || "application/octet-stream",
      r2Key: source.r2Key,
      nodeId: source.nodeId,
      hash,
      // 内容完全相同，直接复用源文件的缩略图对象
      thumbnailKey: source.thumbnailKey,
      createdAt: now,
      updatedAt: now,
    });

    return NextResponse.json({ exists: true, id, size: source.size });
  } catch (err: any) {
    console.error("Upload check error:", err);
    return NextResponse.json(
      { error: err?.message || "check_failed" },
      { status: 500 },
    );
  }
}
