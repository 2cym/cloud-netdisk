import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users, accounts, verificationTokens } from "@/drizzle/schema";
import { verifyPassword } from "@/lib/crypto";
import { effectiveRole, type Role } from "@/lib/roles";
import {
  resolveTokenPermissions,
  serializePermissionAssignment,
  sessionPermissionsPayload,
} from "@/lib/permissions";

export function createAuth(env: Env) {
  const db = getDb(env);

  return NextAuth({
    secret: env.AUTH_SECRET,
    trustHost: true,
    session: { strategy: "jwt" },
    pages: { signIn: "/" },
    adapter: DrizzleAdapter(
      db as unknown as Parameters<typeof DrizzleAdapter>[0],
      {
        usersTable: users as never,
        accountsTable: accounts as never,
        verificationTokensTable: verificationTokens as never,
      } as never,
    ),
    providers: [
      Credentials({
        credentials: {
          email: { label: "Email", type: "email" },
          password: { label: "Password", type: "password" },
        },
        async authorize(creds) {
          const email = String(creds?.email ?? "").toLowerCase().trim();
          const password = String(creds?.password ?? "");
          if (!email || !password) return null;
          const row = await db
            .select()
            .from(users)
            .where(eq(users.email, email))
            .get();
          if (!row || !row.passwordHash) return null;
          const ok = await verifyPassword(password, row.passwordHash);
          if (!ok) return null;
          // 封禁用户禁止登录
          if (row.isBanned) {
            throw new Error("账号已被封禁");
          }
          return {
            id: row.id,
            email: row.email,
            name: row.name ?? undefined,
            role: effectiveRole(row.role, row.email),
            // 携带**数据库原始权限字符串**而不是重新序列化的列表：
            // 只有原样携带，客户端与服务端才能算出同一个权限状态，
            // 否则会出现「界面显示无权限、后端却放行」的显示与执行相反。
            permissions: sessionPermissionsPayload(row.email, row.permissions),
          };
        },
      }),
    ],
    callbacks: {
      async jwt({ token, user }) {
        if (user?.id) {
          token.sub = user.id;
          token.role = user.role ?? "user";
          token.permissions =
            (user.permissions as string | undefined) ??
            serializePermissionAssignment([]);
        }
        // 老 token（本次升级前签发）没有 role/permissions：回填一次并写回 JWT
        if (token.sub && (!token.role || !token.permissions)) {
          const row = await db
            .select({
              role: users.role,
              email: users.email,
              permissions: users.permissions,
            })
            .from(users)
            .where(eq(users.id, token.sub))
            .get();
          if (row) {
            token.role = token.role ?? effectiveRole(row.role, row.email);
            // 老会话自愈：token 里缺 permissions（或是无效的空串）时，
            // 从数据库回填并写回 JWT。
            // 必须走 resolveTokenPermissions：它区分「有效快照」与「无效值」，
            // 用 ?? 兜底会把空串原样留下 → 客户端判成 invalid（无权），
            // 而服务端按数据库判定（有权）→ 出现「界面无权、后端放行」的反向事故。
            token.permissions = resolveTokenPermissions(
              token.permissions as string | undefined,
              row.email,
              row.permissions,
            );
          }
        }
        return token;
      },
      async session({ session, token }) {
        if (session.user) {
          if (token.sub) session.user.id = token.sub;
          // 角色/权限快照：后台改动后，目标用户下次登录才拿到新值
          // token 的索引签名是 unknown，这里显式收敛类型
          session.user.role = (token.role as Role | undefined) ?? "user";
          session.user.permissions =
            (token.permissions as string | undefined) ??
            serializePermissionAssignment([]);
        }
        return session;
      },
    },
  });
}
