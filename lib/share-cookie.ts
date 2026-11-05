import { sha256Hex } from "@/lib/crypto";

/**
 * 分享解锁 cookie 的读写工具。
 * 关键点：cookie 的 path 必须是 "/"，否则下载端点 /api/s/<token>/download 收不到它
 * （历史 bug：path 曾被设为 /s/<token>，导致带密码的分享解锁后永远 401）。
 * 每个 token 用独立 cookie 名，避免多个分享互相覆盖。
 */
export function shareUnlockCookieName(token: string) {
  return `share_unlock_${token}`;
}

/** 无状态解锁证明：sha256(token:shareId:secret) */
export function shareUnlockProof(token: string, shareId: string, secret: string) {
  return sha256Hex(`${token}:${shareId}:${secret}`);
}

export function readCookie(header: string | null | undefined, name: string) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}
