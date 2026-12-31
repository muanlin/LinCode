/**
 * LinCode - 客户端版本号统一读取入口
 *
 * 从根目录 package.json 读取基础版本号；在开发仓库中自动解析 Git 元数据
 * （例如 dev/cloud 上的 1.8.0-wip.0.13 或 1.8.0-dev.g<hash>），在 SEA 单文件
 * 构建中优先读取内嵌的 build-meta.json。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveLinCodePackageRoot } from "./core/package-root.ts";
import { getSeaAssetText, isSeaRuntime } from "./core/sea-assets.ts";

export interface GitHeadInfo {
  readonly decorations: string;
  readonly shortHash: string;
  readonly subject: string;
}

const WIP_SUBJECT_RE = /^v?(\d+\.\d+\.\d+-wip(?:\.[0-9A-Za-z-]+)*)$/;
const SHORT_HASH_RE = /^[0-9a-f]{4,16}$/i;

export function resolveDevVersionFromGitInfo(baseVersion: string, git: GitHeadInfo): string {
  const base = baseVersion.trim();
  if (!base || base.includes("-")) {
    return base;
  }

  const tokens = git.decorations
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    if (token === `tag: v${base}` || token === `tag: ${base}`) {
      return base;
    }
    if (token === "HEAD -> master" || token === "HEAD -> main") {
      return base;
    }
  }

  const wipMatch = WIP_SUBJECT_RE.exec(git.subject.trim());
  if (wipMatch?.[1]) {
    return wipMatch[1];
  }

  const shortHash = git.shortHash.trim();
  if (SHORT_HASH_RE.test(shortHash)) {
    return `${base}-dev.g${shortHash.toLowerCase()}`;
  }
  return `${base}-dev`;
}

function readGitHeadInfo(pkgRoot: string): GitHeadInfo | undefined {
  if (!existsSync(join(pkgRoot, ".git"))) {
    return undefined;
  }
  try {
    const res = spawnSync(
      "git",
      ["log", "-n", "1", "--decorate=short", "--format=%D%x1f%h%x1f%s"],
      {
        cwd: pkgRoot,
        encoding: "utf-8",
        timeout: 1500,
        windowsHide: true
      }
    );
    if (res.status !== 0 || typeof res.stdout !== "string") {
      return undefined;
    }
    const line = res.stdout.replace(/\r?\n$/, "");
    const parts = line.split("\x1f");
    return {
      decorations: (parts[0] ?? "").trim(),
      shortHash: (parts[1] ?? "").trim(),
      subject: (parts[2] ?? "").trim()
    };
  } catch {
    return undefined;
  }
}

function readSeaBuildVersion(): string | undefined {
  try {
    const raw = getSeaAssetText("build-meta.json");
    if (!raw) {
      return undefined;
    }
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim() !== "") {
      return parsed.version.trim();
    }
  } catch {
    // 忽略损坏的 build-meta.json，回退到 package.json
  }
  return undefined;
}

export function readPackageVersion(fromMetaUrl = import.meta.url): string {
  try {
    const raw =
      getSeaAssetText("package.json") ??
      readFileSync(resolve(resolveLinCodePackageRoot(fromMetaUrl), "package.json"), "utf-8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim() !== "") {
      return pkg.version.trim();
    }
  } catch {
    // 兜底返回未知版本，避免初始化阶段阻断启动
  }
  return "0.0.0-unknown";
}

export function resolveAppVersion(fromMetaUrl = import.meta.url): string {
  const seaVersion = readSeaBuildVersion();
  if (seaVersion) {
    return seaVersion;
  }

  const baseVersion = readPackageVersion(fromMetaUrl);
  if (isSeaRuntime() || baseVersion === "0.0.0-unknown" || baseVersion.includes("-")) {
    return baseVersion;
  }

  const pkgRoot = resolveLinCodePackageRoot(fromMetaUrl);
  const gitInfo = readGitHeadInfo(pkgRoot);
  if (gitInfo) {
    return resolveDevVersionFromGitInfo(baseVersion, gitInfo);
  }
  return baseVersion;
}

export const PACKAGE_VERSION = readPackageVersion();
export const APP_VERSION = resolveAppVersion();
