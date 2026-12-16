/**
 * LinCode - Node.js 运行时版本前置检查
 *
 * 版本要求以 package.json 的 `engines.node` 为单一来源（与 README、/doctor 保持一致）；
 * 仅当下游衍生项目缺少该字段时回退到内置下限。
 *
 * 低于要求时不做静默容忍：旧版本在类型剥离、node:sqlite 等能力上表现不一致，会出现
 * 难以定位的挂起或部分功能失效，因此必须在装配任何插件之前快速失败并给出明确指引。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveLinCodePackageRoot } from "../core/shared/package-root.ts";
import { getSeaAssetText } from "../core/shared/sea-assets.ts";

/** 下游项目 package.json 未声明 engines.node 时使用的内置下限 */
export const FALLBACK_MIN_NODE_MAJOR = 24;

function readDeclaredMinNodeMajor(): number {
  try {
    const raw =
      getSeaAssetText("package.json") ??
      readFileSync(resolve(resolveLinCodePackageRoot(import.meta.url), "package.json"), "utf-8");
    const pkg = JSON.parse(raw) as { engines?: { node?: unknown } };
    const range = typeof pkg.engines?.node === "string" ? pkg.engines.node : "";
    const match = />=\s*(\d+)/.exec(range);
    if (match?.[1]) {
      return Number.parseInt(match[1], 10);
    }
  } catch {
    // package.json 不可读时回退内置下限，避免检查本身阻断启动
  }
  return FALLBACK_MIN_NODE_MAJOR;
}

/** 启动要求的最低 Node.js 主版本号 */
export const MIN_NODE_MAJOR: number = readDeclaredMinNodeMajor();

export function isSupportedNodeVersion(nodeVersion: string = process.versions.node): boolean {
  const major = Number.parseInt(nodeVersion.split(".")[0] ?? "", 10);
  return Number.isInteger(major) && major >= MIN_NODE_MAJOR;
}

export function formatUnsupportedNodeMessage(nodeVersion: string = process.versions.node): string {
  return (
    `LinCode 需要 Node.js >= ${MIN_NODE_MAJOR}.0.0，当前为 v${nodeVersion}。` +
    "请切换到受支持的 Node.js 版本后重新启动（可用 nvm / fnm 切换，或运行 lincode --doctor 查看诊断）。"
  );
}

/**
 * 断言当前 Node.js 版本受支持，否则抛出带指引的错误。
 * 由 CLI 启动入口与 startFromAppConfig 在装配插件之前调用。
 */
export function assertSupportedNodeVersion(nodeVersion: string = process.versions.node): void {
  if (!isSupportedNodeVersion(nodeVersion)) {
    throw new Error(formatUnsupportedNodeMessage(nodeVersion));
  }
}
