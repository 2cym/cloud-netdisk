import type { DefaultSession } from "next-auth";
import type { Role } from "@/lib/roles";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: Role;
      /** 序列化后的权限 JSON 字符串（用 parsePermissions 解析） */
      permissions: string;
    } & DefaultSession["user"];
  }

  interface User {
    role?: Role;
    /** 序列化后的权限 JSON 字符串（authorize → jwt 快照传递用） */
    permissions?: string;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    role?: Role;
    /** 序列化后的权限 JSON 字符串 */
    permissions?: string;
  }
}
