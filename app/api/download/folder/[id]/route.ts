export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Db, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { getStorageForNode } from "@/lib/storage-nodes";
import { storageErrorResponse } from "@/lib/storage-error";
import { classifyUpstreamFailure } from "@/lib/upstream-error";
import {
  DOWNLOAD_QUOTA_ERROR,
  DOWNLOAD_QUOTA_STATUS,
  reserveDownloadQuota,
  secondsUntilUtcMidnight,
} from "@/lib/download-quota";
import type { Storage } from "@/lib/storage";
import { Zip, ZipPassThrough } from "fflate";

/**
 * 文件夹流式打包下载。
 *
 * 关键约束（Worker 128MB 内存上限）：
 * - 全程 TransformStream + ReadableStream pipe，绝不 arrayBuffer() 聚合；
 * - 每个文件从 B2 读到一块就往 zip 里压一块，边读边写；
 * - 采用 ZIP Store（不压缩）模式，避免同步 deflate 打断流式背压；
 * - 不设置 Content-Length，由 chunked 传输完成。
 */

type Entry = {
  path: string; // 相对根目录的路径，含文件名
  key: string; // B2 对象键
  nodeId: string | null;
  size: number; // 文件字节数（配额预扣用）
};

/** 广度优先收集目录下所有文件（跳过回收站中的节点），并构造相对路径 */
async function collectEntries(
  db: Db,
  userId: string,
  rootId: string,
): Promise<Entry[]> {
  const out: Entry[] = [];
  const queue: { id: string; path: string }[] = [{ id: rootId, path: "" }];

  while (queue.length) {
    const node = queue.shift()!;
    const children = await db
      .select()
      .from(files)
      .where(
        and(
          eq(files.userId, userId),
          eq(files.parentId, node.id),
          eq(files.isDeleted, false),
        ),
      )
      .all();

    for (const c of children) {
      const p = node.path ? `${node.path}/${c.name}` : c.name;
      if (c.isFolder) {
        queue.push({ id: c.id, path: p });
      } else if (c.r2Key) {
        out.push({
          path: p,
          key: c.r2Key,
          nodeId: c.nodeId ?? null,
          size: Number(c.size ?? 0),
        });
      }
    }
  }

  return out;
}

/** 同名条目去重，避免 ZIP 内重复路径导致解压冲突 */
function uniquePath(path: string, used: Set<string>): string {
  if (!used.has(path)) {
    used.add(path);
    return path;
  }
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";

  for (let i = 1; i < 1000; i++) {
    const candidate = `${dir}${stem} (${i})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${path}-${Date.now()}`;
  used.add(fallback);
  return fallback;
}

function attachmentDisposition(name: string) {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export async function GET(
  _req: Request,
  { params }: { params: { id: string } },
) {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const userId = session.user.id;
  const db = getDb(e);

  const root = await db
    .select()
    .from(files)
    .where(and(eq(files.id, params.id), eq(files.userId, userId)))
    .get();
  if (!root || !root.isFolder || root.isDeleted) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const entries = await collectEntries(db, userId, root.id);
  const rootName = root.name;

  // ---- 配额预扣：整包一次预扣 ----
  // ZIP 是 STORE 模式（不压缩），实际吐出的字节约等于文件总大小。
  // 预扣必须在**开始流式打包之前**：超限时不能先从 B2 拉一半数据再拒绝。
  // 说明：打包中途失败（客户端断开 / 上游异常）时**不归还**额度——
  //       客户端确实已经收到了一部分数据，B2 侧也已消耗对应字节；
  //       只有「一个字节都没传出去」的失败才归还（见各单文件出口）。
  const totalBytes = entries.reduce((sum, e) => sum + (e.size || 0), 0);
  const reserve = await reserveDownloadQuota(
    db,
    userId,
    session.user.email,
    totalBytes,
  );
  if (!reserve.ok) {
    return NextResponse.json(
      {
        error: DOWNLOAD_QUOTA_ERROR,
        used: reserve.used,
        quota: reserve.quota,
      },
      {
        status: DOWNLOAD_QUOTA_STATUS,
        headers: { "Retry-After": String(secondsUntilUtcMidnight()) },
      },
    );
  }

  // 预解析每个节点对应的存储客户端。
  // 文件夹里的文件可能分散在多个节点上，任一节点缺失/损坏就整体失败，
  // 避免打出半截 zip 却只看到一个 200。
  const storages = new Map<string | null, Storage>();
  try {
    for (const entry of entries) {
      const key = entry.nodeId ?? null;
      if (!storages.has(key)) {
        storages.set(key, await getStorageForNode(db, e, entry.nodeId));
      }
    }
  } catch (err) {
    const resp = storageErrorResponse(err);
    if (resp) return resp;
    throw err;
  }

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  // fflate 的 Zip 是「推送式」：回调同步产出压缩块，这里先入队，
  // 再由 drain() 逐块写入 TransformStream，await writer.write 天然形成背压。
  const queue: Uint8Array[] = [];
  let zipError: Error | null = null;

  const zip = new Zip((err, data) => {
    if (err) {
      zipError = err;
      return;
    }
    if (data && data.length) queue.push(data);
  });

  async function drain() {
    while (queue.length) {
      const chunk = queue.shift()!;
      await writer.write(chunk);
    }
  }

  const used = new Set<string>();
  const zipPath = (p: string) => `${rootName}/${p}`;

  void (async () => {
    try {
      for (const entry of entries) {
        if (zipError) break;

        const name = uniquePath(zipPath(entry.path), used);
        const zEntry = new ZipPassThrough(name);
        zip.add(zEntry);

        const storage = storages.get(entry.nodeId ?? null)!;
        let upstream: Response | null = null;
        try {
          upstream = await storage.getObject(entry.key);
        } catch (err) {
          // 网络异常 / 节点不可达：无法判断对象是否真的存在，
          // 不能当作「文件缺失」写空条目（那会让用户拿到一个
          // 看起来正常、实际内容缺失的 zip）。
          console.error(`ZIP 读取对象失败: ${entry.key}`, err);
          throw new Error(`ZIP 读取对象失败(transport): ${entry.key}`);
        }

        if (!upstream || !upstream.ok || !upstream.body) {
          if (upstream && upstream.status !== 404) {
            // 上游拒绝 / 故障（例如配额触顶 403）同样不是「文件不存在」，
            // 写空条目会让用户拿到内容全空的 zip 而毫无察觉。
            // 这里直接中止整包：客户端会看到下载失败，比静默产出空文件诚实。
            const failure = classifyUpstreamFailure(upstream.status);
            throw new Error(`ZIP 读取对象失败(${failure.reason}): ${entry.key}`);
          }
          // 对象确实缺失：写入空条目，保证压缩包结构完整
          zEntry.push(new Uint8Array(0), true);
          await drain();
          continue;
        }

        const reader = upstream.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length) {
            zEntry.push(value, false);
            await drain();
          }
        }
        zEntry.push(new Uint8Array(0), true);
        await drain();
      }

      zip.end();
      await drain();
      await writer.close();
    } catch (err) {
      // 客户端断开或上游异常：直接中止流，不做内存兜底
      try {
        await writer.abort(err);
      } catch {}
    }
  })();

  const headers = new Headers({
    "Content-Type": "application/zip",
    "Content-Disposition": attachmentDisposition(`${root.name}.zip`),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });

  return new Response(readable as ReadableStream, { headers });
}
