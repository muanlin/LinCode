/**
 * LinCode - 客户端版本号统一读取入口
 *
 * 从根目录 package.json 读取 version，确保欢迎页、状态栏与 /help 诊断界面版本始终同步。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLinCodePackageRoot } from "./core/shared/package-root.ts";
import { getSeaAssetText } from "./core/shared/sea-assets.ts";

function readPackageVersion(): string {
  try {
    const raw =
      getSeaAssetText("package.json") ??
      readFileSync(resolve(resolveLinCodePackageRoot(import.meta.url), "package.json"), "utf-8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
      return pkg.version.trim();
    }
  } catch {
    // 兜底返回未知版本，避免初始化阶段阻断启动
  }
  return "0.0.0-unknown";
}

export const APP_VERSION = readPackageVersion();
