import { NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { and, eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { files } from "@/drizzle/schema";
import { createAuth } from "@/lib/auth";

export const runtime = "nodejs";

export type FolderTreeNode = {
  id: string;
  name: string;
  parentId: string | null;
  /** 从根到当前节点的名称路径（含当前节点），用于「移动到」对话框展示 */
  path: string[];
  children: FolderTreeNode[];
};

/**
 * 返回当前用户的文件夹树（仅 id / name / parentId / path）。
 * 扁平数据在服务端一次性组装成嵌套结构，前端无需递归查询。
 *
 * path 是「移动到」对话框需要的：同名文件夹可能出现在不同分支下，
 * 只给名字用户分不清，把完整路径一并给出才可选择。
 */
export async function GET() {
  const { env } = await getCloudflareContext({ async: true });
  const e = env as unknown as Env;
  const { auth } = createAuth(e);
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = getDb(e);
  const rows = await db
    .select({
      id: files.id,
      name: files.name,
      parentId: files.parentId,
    })
    .from(files)
    .where(
      and(
        eq(files.userId, session.user.id),
        eq(files.isFolder, true),
        eq(files.isDeleted, false),
      ),
    )
    .all();

  const map = new Map<string, FolderTreeNode>();
  for (const r of rows) {
    map.set(r.id, { id: r.id, name: r.name, parentId: r.parentId, path: [], children: [] });
  }

  const roots: FolderTreeNode[] = [];
  for (const node of map.values()) {
    const parent = node.parentId ? map.get(node.parentId) : null;
    if (parent) {
      parent.children.push(node);
    } else {
      // 父级不在结果集中（父被删除或为根）时提升为顶层，避免节点丢失
      roots.push(node);
    }
  }

  // 计算 path：从根往下累加名称
  const buildPath = (node: FolderTreeNode, prefix: string[]) => {
    const next = [...prefix, node.name];
    node.path = next;
    for (const child of node.children) buildPath(child, next);
  };
  for (const r of roots) buildPath(r, []);

  const byName = (a: FolderTreeNode, b: FolderTreeNode) =>
    a.name.localeCompare(b.name, "zh-Hans-CN");
  const sortDeep = (list: FolderTreeNode[]) => {
    list.sort(byName);
    for (const n of list) if (n.children.length) sortDeep(n.children);
  };
  sortDeep(roots);

  return NextResponse.json({ tree: roots, total: rows.length });
}
