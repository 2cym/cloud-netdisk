import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { DrizzleAdapter } from "@auth/drizzle-adapter";
import { eq } from "drizzle-orm";
import { getDb, type Env } from "@/lib/db";
import { users, accounts, verificationTokens } from "@/drizzle/schema";
import { verifyPassword } from "@/lib/crypto";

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
          return { id: row.id, email: row.email, name: row.name ?? undefined };
        },
      }),
    ],
    callbacks: {
      async jwt({ token, user }) {
        if (user?.id) token.sub = user.id;
        return token;
      },
      async session({ session, token }) {
        if (session.user && token.sub) session.user.id = token.sub;
        return session;
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
