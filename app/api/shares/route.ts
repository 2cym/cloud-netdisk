import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files, shares } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import { hashPassword } from "@/lib/crypto";
import { isMainAdmin } from "@/lib/roles";
import { AUDIT_ACTIONS, writeAuditLog } from "@/lib/audit";
import { changedRows } from "@/lib/file-move";
import {
  remainingDownloads,
  releaseShareCreate,
  reserveShareCreate,
  resolveExpiry,
  resolveMaxDownloads,
  readShareCreateLimit,
  shareStatus,
  SHARE_CREATE_LIMIT_ERROR,
  SHARE_CREATE_LIMIT_STATUS,
  type ShareStatus,
} from "@/lib/share-limits";

export const runtime = "nodejs";

async function resolveUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  return {
    e,
    userId: session?.user?.id ?? null,
    email: session?.user?.email ?? null,
  };
}

function genToken() {
  // 6 位 base36 随机，避免歧义字符
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  const rand = crypto.getRandomValues(new Uint8Array(6));
  for (let i = 0; i < 6; i++) out += chars[rand[i] % chars.length];
  return out;
}

/**
 * 复用一条已存在的分享：把本次请求新指定的限制落到它上面。
 *
 * 用户改了有效期/次数上限/密码，期望**立刻生效**，
 * 而不是拿回一个「旧设置还在」的链接。
 */
async function reuseShare(
  db: ReturnType<typeof getDb>,
  existing: { id: string; token: string; expiresAt?: Date | null; maxDownloads?: number | null },
  body: { expiresInHours?: number | null; maxDownloads?: number | null; password?: string },
  expiry: { expiresAt: Date | null },
  limit: { maxDownloads: number | null },
) {
  const patch: {
    expiresAt?: Date | null;
    maxDownloads?: number | null;
    password?: string | null;
  } = {};
  if (body.expiresInHours !== undefined) patch.expiresAt = expiry.expiresAt;
  if (body.maxDownloads !== undefined) patch.maxDownloads = limit.maxDownloads;
  if (body.password && String(body.password).length > 0) {
    patch.password = await hashPassword(String(body.password));
  }
  if (Object.keys(patch).length > 0) {
    await db.update(shares).set(patch).where(eq(shares.id, existing.id)).run();
  }
  return {
    token: existing.token,
    url: `/s/${existing.token}`,
    expiresAt: (patch.expiresAt ?? existing.expiresAt)?.toISOString() ?? null,
    maxDownloads: patch.maxDownloads ?? existing.maxDownloads ?? null,
  };
}

export async function GET() {
  const { e, userId } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const db = getDb(e);
  const rows = await db
    .select({
      id: shares.id,
      token: shares.token,
      hasPassword: shares.password,
      expiresAt: shares.expiresAt,
      createdAt: shares.createdAt,
      fileId: shares.fileId,
      fileName: files.name,
      fileSize: files.size,
      downloadCount: shares.downloadCount,
      maxDownloads: shares.maxDownloads,
    })
    .from(shares)
    .innerJoin(files, eq(shares.fileId, files.id))
    .where(eq(shares.userId, userId))
    .orderBy(desc(shares.createdAt))
    .all();

  return NextResponse.json({
    shares: rows.map((r) => ({
      id: r.id,
      token: r.token,
      hasPassword: r.hasPassword != null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      createdAt: r.createdAt?.toISOString() ?? null,
      fileId: r.fileId,
      fileName: r.fileName,
      fileSize: r.fileSize,
      downloadCount: r.downloadCount ?? 0,
      maxDownloads: r.maxDownloads ?? null,
      remainingDownloads: remainingDownloads(r),
      status: shareStatus(r) as ShareStatus,
    })),
  });
}

export async function POST(req: Request) {
  const { e, userId, email } = await resolveUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as {
    fileId?: string;
    password?: string;
    customToken?: string;
    /** 有效期（小时）：省略/0 = 永久；1..720 */
    expiresInHours?: number | null;
    /** 允许下载的最大次数：省略/null/0 = 不限 */
    maxDownloads?: number | null;
  } | null;
  if (!body?.fileId) {
    return NextResponse.json({ error: "fileId_required" }, { status: 400 });
  }

  // 有效期与次数上限的取值校验（先校验，再落库）
  const expiry = resolveExpiry(body.expiresInHours);
  if (!expiry.ok) {
    return NextResponse.json({ error: "invalid_expiry" }, { status: 400 });
  }
  const limit = resolveMaxDownloads(body.maxDownloads);
  if (!limit.ok) {
    return NextResponse.json({ error: "invalid_max_downloads" }, { status: 400 });
  }

  // 自定义短链接：仅主管理员可用，后端严格校验，防越权
  let customToken: string | undefined;
  if (body.customToken && String(body.customToken).trim()) {
    if (!isMainAdmin(email)) {
      return NextResponse.json({ error: "custom_token_forbidden" }, { status: 403 });
    }
    const t = String(body.customToken).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(t)) {
      return NextResponse.json({ error: "invalid_token_format" }, { status: 400 });
    }
    customToken = t;
  }

  const db = getDb(e);
  const file = await db
    .select()
    .from(files)
    .where(and(eq(files.id, body.fileId), eq(files.userId, userId)))
    .get();
  if (!file || file.isDeleted) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (file.isFolder) {
    return NextResponse.json({ error: "folder_not_shareable" }, { status: 400 });
  }

  // 已有分享则复用（同一文件只保留一条分享）
  const existing = await db
    .select()
    .from(shares)
    .where(and(eq(shares.fileId, file.id), eq(shares.userId, userId)))
    .get();
  if (existing) {
    // 复用时把**新指定**的限制落到这条分享上：
    // 用户改了有效期/次数上限/密码，期望立刻生效，
    // 而不是拿回一个「旧设置还在」的链接。
    return NextResponse.json(await reuseShare(db, existing, body, expiry, limit));
  }

  let token = customToken ?? genToken();
  // 碰撞重试（自定义短链被占用则直接 409）
  for (let i = 0; i < 5; i++) {
    const dup = await db
      .select({ id: shares.id })
      .from(shares)
      .where(eq(shares.token, token))
      .get();
    if (!dup) break;
    if (customToken) {
      return NextResponse.json({ error: "token_taken" }, { status: 409 });
    }
    token = genToken();
  }

  const passwordHash =
    body.password && String(body.password).length > 0
      ? await hashPassword(String(body.password))
      : null;

  const now = new Date();
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const expiresAtSeconds = expiry.expiresAt
    ? Math.floor(expiry.expiresAt.getTime() / 1000)
    : null;

  // ---- 用户级「每日创建分享」上限（Phase 10 · 方向 B）：先占名额，再落库 ----
  //
  // 只在「确实要新建一条分享」的路径上占用：
  // - 上面的 existing 分支（已有分享 → 复用）不占用名额；
  // - 主管理员豁免（与下载配额同一语义）；
  // - `share_create_limit` 为 null（存量默认）→ 完全不写任何记录，行为零变化。
  let reservedDay: string | null = null;
  if (!isMainAdmin(email)) {
    const createLimit = await readShareCreateLimit(db, userId);
    if (createLimit !== null) {
      const slot = await reserveShareCreate(db, userId, createLimit);
      if (!slot.ok) {
        // 限额只拦「新建」：并发窗口里同文件可能刚被另一个请求建出分享，
        // 此时复用已有分享并不消耗名额，不应误拒为 429（与「复用不占名额」一致）。
        const raced = await db
          .select()
          .from(shares)
          .where(and(eq(shares.fileId, file.id), eq(shares.userId, userId)))
          .get();
        if (raced) {
          return NextResponse.json(await reuseShare(db, raced, body, expiry, limit));
        }
        return NextResponse.json(
          {
            error: SHARE_CREATE_LIMIT_ERROR,
            limit: slot.limit,
            used: slot.used,
            day: slot.day,
          },
          { status: SHARE_CREATE_LIMIT_STATUS },
        );
      }
      reservedDay = slot.day;
    }
  }

  // ---- 条件式 INSERT：把「同一文件只保留一条分享」写进语句本身 ----
  //
  // 【为什么不能用「先查后写」】
  // 上面那次 SELECT 与这里的 INSERT 之间存在读-改-写窗口：
  // 两个并发 POST 同一 fileId 时，双方都查不到 existing，都会执行 INSERT，
  // 最终产生**两条**分享记录（token 不同，不撞 token 唯一约束）。
  // 后果是 max_downloads 上限被绕过 —— 两条分享各自计满额，
  // 实际上限翻倍；且下载次数被拆成两条互不相干的计数线。
  //
  // 【为什么不用唯一约束】
  // `UNIQUE(file_id, user_id)` 需要生产数据库迁移（涉及真实 schema 变更，
  // 未获授权）。这里用**单语句原子**的写法达成同样的保证：
  // SQLite/D1 的写语句串行化执行，第二个并发 INSERT 执行时
  // NOT EXISTS 已能看到第一个 INSERT 的结果 → 不会重复插入。
  // 与 lib/file-move.ts 的同名守卫是同一套思路。
  let inserted;
  try {
    inserted = await db.run(sql`
      INSERT INTO shares (id, file_id, user_id, token, password, expires_at, max_downloads, created_at)
      SELECT ${crypto.randomUUID()}, ${file.id}, ${userId}, ${token}, ${passwordHash}, ${expiresAtSeconds}, ${limit.maxDownloads}, ${nowSeconds}
      WHERE NOT EXISTS (
        SELECT 1 FROM shares WHERE file_id = ${file.id} AND user_id = ${userId}
      )
    `);
  } catch (err) {
    // 写入异常 → 本次没有真正建出分享，归还刚占用的名额，避免用户被白扣
    if (reservedDay) await releaseShareCreate(db, userId, reservedDay);
    throw err;
  }

  if (changedRows(inserted) === 0) {
    // 没有新建分享（并发窗口内同文件已被另一个请求建出）→ 归还名额（复用不计次数）
    if (reservedDay) await releaseShareCreate(db, userId, reservedDay);

    // 并发窗口内另一个请求已为同一文件创建了分享 → 复用那一条，
    // 并把本次指定的限制落到它上面（而不是再插一条）。
    const concurrent = await db
      .select()
      .from(shares)
      .where(and(eq(shares.fileId, file.id), eq(shares.userId, userId)))
      .get();
    if (!concurrent) {
      // 理论上不可达（INSERT 被守卫挡下说明已存在），但不能静默成功。
      return NextResponse.json({ error: "share_conflict" }, { status: 409 });
    }
    return NextResponse.json(await reuseShare(db, concurrent, body, expiry, limit));
  }

  await writeAuditLog(e, { id: userId, email }, AUDIT_ACTIONS.shareCreate, file.id, {
    token,
    fileName: file.name,
    hasPassword: passwordHash != null,
    custom: Boolean(customToken),
    expiresAt: expiry.expiresAt?.toISOString() ?? null,
    maxDownloads: limit.maxDownloads,
  });

  return NextResponse.json(
    {
      token,
      url: `/s/${token}`,
      expiresAt: expiry.expiresAt?.toISOString() ?? null,
      maxDownloads: limit.maxDownloads,
    },
    { status: 201 },
  );
}