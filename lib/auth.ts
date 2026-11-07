import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users, accounts, verificationTokens } from "@/drizzle/schema";
import { verifyPassword } from "@/lib/crypto";
import { effectiveRole, isMainAdmin, type Role } from "@/lib/roles";
import {
  PERMISSIONS,
  parsePermissions,
  serializePermissions,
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
            permissions: serializePermissions(
              isMainAdmin(row.email) ? [...PERMISSIONS] : parsePermissions(row.permissions),
            ),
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
            (user.permissions as string | undefined) ?? serializePermissions([]);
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
            token.permissions =
              token.permissions ??
              serializePermissions(
                isMainAdmin(row.email)
                  ? [...PERMISSIONS]
                  : parsePermissions(row.permissions),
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
            (token.permissions as string | undefined) ?? serializePermissions([]);
        }
        return session;
      },
    },
  });
}
