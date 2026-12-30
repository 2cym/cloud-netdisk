export const runtime = "nodejs";
import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq, isNull, like, or } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";
import {
  changedRows,
  guardedCreateInsert,
  validateName,
} from "@/lib/file-move";

async function resolveEnvAndUser() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) return { e, userId: null as string | null };
  return { e, userId: session.user.id };
}

// 按 type 拼 mime 过滤条件；未知类型返回 null（忽略）
function typeCondition(type: string) {
  switch (type) {
    case "image":
      return like(files.mime, "image/%");
    case "video":
      return like(files.mime, "video/%");
    case "audio":
      return like(files.mime, "audio/%");
    case "document":
      return or(
        like(files.mime, "application/pdf"),
        like(files.mime, "text/%"),
        like(files.mime, "application/msword"),
        like(files.mime, "application/vnd.ms-excel"),
        like(files.mime, "application/vnd.openxmlformats-officedocument%"),
      );
    case "archive":
      return or(
        like(files.mime, "application/zip"),
        like(files.mime, "application/x-rar-compressed"),
        like(files.mime, "application/x-tar"),
        like(files.mime, "application/x-7z-compressed"),
        like(files.mime, "application/gzip"),
      );
    default:
      return null;
  }
}

export async function GET(req: Request) {
  const { e, userId } = await resolveEnvAndUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const parentId = url.searchParams.get("parentId") || null;
  const q = (url.searchParams.get("q") || "").trim();
  const type = url.searchParams.get("type") || "";

  const db = getDb(e);

  // 动态拼接条件：userId + isDeleted=false 恒有；q/type/parentId 按需加入
  const conditions = [
    eq(files.userId, userId),
    eq(files.isDeleted, false),
  ];
  if (parentId) {
    conditions.push(eq(files.parentId, parentId));
  } else if (!q && !type) {
    // 无搜索无分类时，只看根目录
    conditions.push(isNull(files.parentId));
  }
  if (q) conditions.push(like(files.name, `%${q}%`));
  const tc = type ? typeCondition(type) : null;
  if (tc) conditions.push(tc);

  const rows = await db
    .select()
    .from(files)
    .where(and(...conditions))
    .all();

  return NextResponse.json({
    files: rows.map((r) => ({
      ...r,
      createdAt: r.createdAt?.toISOString() ?? r.createdAt,
      updatedAt: r.updatedAt?.toISOString() ?? r.updatedAt,
    })),
  });
}

/**
 * 新建文件夹 / 新建空文件。
 *
 * 同名判定用**一条条件式 INSERT**（守卫写在语句里），而不是「先查后写」：
 * 写锁串行化保证「查 + 写」是同一个原子步骤，两个并发请求只会成功一个，
 * 不会出现同名文件夹。
 *
 * 同名口径与 WebDAV / 开放 API 一致：**大小写不敏感**；
 * 已软删除（回收站里）的条目不构成冲突；别的用户的同名条目不构成冲突。
 */
export async function POST(req: Request) {
  const { e, userId } = await resolveEnvAndUser();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => null)) as {
    name?: string;
    parentId?: string | null;
    isFolder?: boolean;
  } | null;

  const nameCheck = validateName(body?.name);
  if (!nameCheck.ok) {
    return NextResponse.json(
      { error: "invalid_name", message: nameCheck.reason },
      { status: 400 },
    );
  }
  const name = nameCheck.name;

  const parentId = body?.parentId ?? null;
  const db = getDb(e);

  // 目标父目录必须存在、属于当前用户、且是文件夹
  if (parentId) {
    const parent = await db
      .select({ id: files.id, isFolder: files.isFolder })
      .from(files)
      .where(
        and(
          eq(files.id, parentId),
          eq(files.userId, userId),
          eq(files.isDeleted, false),
        ),
      )
      .get();
    if (!parent || !parent.isFolder) {
      return NextResponse.json(
        { error: "invalid_parent", message: "目标目录不存在" },
        { status: 404 },
      );
    }
  }

  const id = crypto.randomUUID();
  const now = new Date();
  // 注意：drizzle 的 timestamp 模式存的是**秒**（不是毫秒），
  // 这里直接写原始 SQL 绕过了 drizzle 的 mapToDriverValue，必须自己换算。
  const nowSeconds = Math.floor(now.getTime() / 1000);

  // 条件式 INSERT：NOT EXISTS 守卫直接写在语句里，避免「先查后写」的竞态。
  // parent_id 用 `IS ?` 比较，根目录（NULL）也能正确参与同名判定。
  // 守卫语句与测试共用同一份定义（lib/file-move.ts），避免两处漂移。
  const inserted = await db.run(
    guardedCreateInsert({
      id,
      userId,
      name,
      parentId,
      isFolder: Boolean(body?.isFolder),
      createdAtSeconds: nowSeconds,
    }),
  );

  // changes = 0 ⇒ 目标位置已有同名条目
  const changes = changedRows(inserted);
  if (changes === 0) {
    return NextResponse.json(
      { error: "name_conflict", message: "目标位置已存在同名文件" },
      { status: 409 },
    );
  }

  return NextResponse.json({ id }, { status: 201 });
}
