import { pathToFileURL } from "node:url";
import path from "node:path";
import { existsSync } from "node:fs";

/**
 * 测试期的模块解析器：
 * 1. 把 `@/xxx` 映射到仓库根目录下的 `xxx`；
 * 2. 相对导入补上 TS 扩展名（TS 源码里写的是 "./auth"，磁盘上是 auth.ts）；
 * 3. 无 exports 字段的老包（Next 14 的 "next/server"）补 .js 后缀。
 *
 * Node 26 原生支持 TypeScript，无需引入 tsx / ts-node。
 */
const root = path.resolve(import.meta.dirname, "..");

function resolveWithExt(target) {
  if (existsSync(target)) return target;
  for (const ext of [".ts", ".tsx", ".mts", ".js", "/index.ts", "/index.tsx"]) {
    const candidate = target + ext;
    if (existsSync(candidate)) return candidate;
  }
  return target;
}

function hasExtension(specifier) {
  return /\.[cm]?[jt]sx?$/.test(specifier);
}

export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    const target = resolveWithExt(path.join(root, specifier.slice(2)));
    return nextResolve(pathToFileURL(target).href, context);
  }

  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const candidates = hasExtension(specifier)
      ? [specifier]
      : [
          specifier + ".ts",
          specifier + ".tsx",
          specifier + ".js",
          specifier + "/index.ts",
          specifier + "/index.tsx",
        ];
    let lastError;
    for (const candidate of candidates) {
      try {
        return nextResolve(candidate, context);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError;
  }

  return nextResolve(specifier, context).catch((err) => {
    for (const ext of [".js", "/index.js", ".mjs"]) {
      try {
        return nextResolve(specifier + ext, context);
      } catch {
        /* 继续尝试下一个扩展名 */
      }
    }
    throw err;
  });
}
