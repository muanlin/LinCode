/**
 * LinCode - 客户端版本号统一读取入口
 *
 * 从根目录 package.json 读取 version，确保欢迎页、状态栏与 /help 诊断界面版本始终同步。
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function readPackageVersion(): string {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(resolve(dir, "..", "package.json"), "utf-8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
      return pkg.version.trim();
    }
  } catch {
    // 忽略异常并回退到默认版本
  }
  return "1.1.2";
}

export const APP_VERSION = readPackageVersion();
