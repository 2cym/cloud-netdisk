import { and, eq, inArray, lt } from "drizzle-orm";
import { files, uploadSessions, webdavLocks } from "@/drizzle/schema";
import { getDb, type Env } from "@/lib/db";
import { getStorageForNode } from "@/lib/storage-nodes";

/** 回收站保留天数 */
const RETENTION_DAYS = 30;
/** 未完成的分片会话超过该时长视为废弃 */
const SESSION_MAX_AGE_HOURS = 24;
/** D1 单语句绑定参数上限 100，留出余量分批 */
const CHUNK = 50;

export type CleanupReport = {
  purgedFiles: number;
  purgedObjects: number;
  purgedThumbnails: number;
  purgedSessions: number;
  purgedLocks: number;
  startedAt: string;
  finishedAt: string;
};

/**
 * 清理任务（可被 cron 接口与手动调用复用）：
 * 1. 物理删除回收站中超过 30 天的文件，并做跨记录引用检查（秒传会共享同一对象）
 * 2. 清理 24 小时前的分片上传会话
 * 3. 清理过期的 WebDAV 锁并复位 is_locked
 */
export async function runCleanup(env: Env): Promise<CleanupReport> {
  const startedAt = new Date().toISOString();
  const db = getDb(env);
  const now = new Date();

  const fileCutoff = new Date(now.getTime() - RETENTION_DAYS * 86400 * 1000);
  const sessionCutoff = new Date(
    now.getTime() - SESSION_MAX_AGE_HOURS * 3600 * 1000,
  );

  // ---------- 1. 回收站 ----------
  const expired = await db
    .select()
    .from(files)
    .where(
      and(
        eq(files.isDeleted, true),
        lt(files.deletedAt, fileCutoff),
      ),
    )
    .all();

  let purgedObjects = 0;
  let purgedThumbnails = 0;

  if (expired.length > 0) {
    const deletedIds = expired.map((r) => r.id);

    // 先删库，再判断对象是否仍被其他记录引用（秒传共享 r2Key / thumbnailKey）
    for (let i = 0; i < deletedIds.length; i += CHUNK) {
      await db
        .delete(files)
        .where(inArray(files.id, deletedIds.slice(i, i + CHUNK)))
        .run();
    }

    const objects = collectObjects(expired);

    // 统计仍被引用的 key
    const stillUsed = new Set<string>();
    const keyList = [...objects.keys()];
    for (let i = 0; i < keyList.length; i += CHUNK) {
      const slice = keyList.slice(i, i + CHUNK);
      const byR2 = await db
        .select({ k: files.r2Key })
        .from(files)
        .where(inArray(files.r2Key, slice))
        .all();
      const byThumb = await db
        .select({ k: files.thumbnailKey })
        .from(files)
        .where(inArray(files.thumbnailKey, slice))
        .all();
      for (const r of byR2) if (r.k) stillUsed.add(r.k);
      for (const r of byThumb) if (r.k) stillUsed.add(r.k);
    }

    // 按节点分组删除
    const byNode = new Map<string | null, { key: string; isThumb: boolean }[]>();
    for (const [key, meta] of objects) {
      if (stillUsed.has(key)) continue;
      const list = byNode.get(meta.nodeId) ?? [];
      list.push({ key, isThumb: meta.isThumb });
      byNode.set(meta.nodeId, list);
    }

    await Promise.allSettled(
      [...byNode.entries()].map(async ([nodeId, items]) => {
        let storage;
        try {
          storage = await getStorageForNode(db, env, nodeId);
        } catch (err) {
          // 节点已被删除/损坏：对象留在原桶里（无法定位就绝不误删其它桶），只记录日志
          console.error(`[cleanup] 跳过节点 ${nodeId ?? "(env 兜底)"} 的对象清理`, err);
          return;
        }
        await Promise.allSettled(
          items.map(async (it) => {
            try {
              await storage.remove(it.key);
              if (it.isThumb) purgedThumbnails += 1;
              else purgedObjects += 1;
            } catch (err) {
              console.error(`[cleanup] 删除对象失败 ${it.key}`, err);
            }
          }),
        );
      }),
    );
  }

  // ---------- 2. 过期分片会话 ----------
  const staleSessions = await db
    .select({ id: uploadSessions.id })
    .from(uploadSessions)
    .where(lt(uploadSessions.createdAt, sessionCutoff))
    .all();

  if (staleSessions.length > 0) {
    for (let i = 0; i < staleSessions.length; i += CHUNK) {
      await db
        .delete(uploadSessions)
        .where(
          inArray(
            uploadSessions.id,
            staleSessions.slice(i, i + CHUNK).map((r) => r.id),
          ),
        )
        .run();
    }
  }

  // ---------- 3. 过期 WebDAV 锁 ----------
  const expiredLocks = await db
    .select({ id: webdavLocks.id, fileId: webdavLocks.fileId })
    .from(webdavLocks)
    .where(lt(webdavLocks.expiresAt, now))
    .all();

  if (expiredLocks.length > 0) {
    await db.delete(webdavLocks).where(lt(webdavLocks.expiresAt, now)).run();
    const ids = [...new Set(expiredLocks.map((r) => r.fileId))];
    for (let i = 0; i < ids.length; i += CHUNK) {
      await db
        .update(files)
        .set({ isLocked: false })
        .where(inArray(files.id, ids.slice(i, i + CHUNK)))
        .run();
    }
  }

  return {
    purgedFiles: expired.length,
    purgedObjects,
    purgedThumbnails,
    purgedSessions: staleSessions.length,
    purgedLocks: expiredLocks.length,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
}

/** 汇总待删对象及其所属节点；缩略图单独标记便于统计 */
function collectObjects(
  rows: { r2Key: string | null; thumbnailKey: string | null; nodeId: string | null }[],
): Map<string, { nodeId: string | null; isThumb: boolean }> {
  const out = new Map<string, { nodeId: string | null; isThumb: boolean }>();
  for (const r of rows) {
    if (r.r2Key && !out.has(r.r2Key)) {
      out.set(r.r2Key, { nodeId: r.nodeId ?? null, isThumb: false });
    }
    if (r.thumbnailKey && !out.has(r.thumbnailKey)) {
      out.set(r.thumbnailKey, { nodeId: r.nodeId ?? null, isThumb: true });
    }
  }
  return out;
}

