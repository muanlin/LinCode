/**
 * LinCode - 零依赖包根目录定位工具
 *
 * 同时兼容源码直跑（`src/...`）与 TypeScript 编译产物（`dist/src/...`、`dist/bin/...`），
 * 避免硬编码固定层级 `..` 导致编译后路径解析断裂。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 从调用方模块 URL 向上探测 LinCode 包根目录（包含 `package.json` 且 name 为 `lincode` 或首个含 package.json 的祖先目录）。
 */
export function resolveLinCodePackageRoot(fromMetaUrl?: string): string {
  let startDir: string;
  try {
    startDir =
      typeof fromMetaUrl === "string" && fromMetaUrl.startsWith("file:")
        ? dirname(fileURLToPath(fromMetaUrl))
        : dirname(process.execPath);
  } catch {
    startDir = dirname(process.execPath);
  }
  let cursor = startDir;
  let firstPkgDir: string | undefined;

  for (let depth = 0; depth < 6; depth += 1) {
    const pkgPath = join(cursor, "package.json");
    if (existsSync(pkgPath)) {
      firstPkgDir ??= cursor;
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { name?: unknown };
        if (parsed.name === "lincode") {
          return cursor;
        }
      } catch {
        // 忽略损坏的中间 package.json，继续向上查找
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  return firstPkgDir ?? resolve(startDir, "..", "..");
}
