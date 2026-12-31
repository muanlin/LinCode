/**
 * LinCode - 客户端版本号统一读取入口
 *
 * 从根目录 package.json 读取基础版本号；在开发仓库中自动解析 Git 元数据
 * （仅输出正式版 X.Y.Z 或开发版 X.Y.Z-wip.0.N / X.Y.Z-wip），在 SEA 单文件
 * 构建中优先读取内嵌的 build-meta.json。
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveLinCodePackageRoot } from "./core/package-root.ts";
import { getSeaAssetText, isSeaRuntime } from "./core/sea-assets.ts";

export interface GitHeadInfo {
  readonly decorations: string;
  readonly shortHash?: string | undefined;
  readonly subject: string;
  readonly matchesReleaseTree?: boolean | undefined;
}

const WIP_SUBJECT_RE = /^v?(\d+\.\d+\.\d+-wip(?:\.[0-9A-Za-z-]+)*)$/;

function isReleaseRefDecorated(base: string, decorations: string): boolean {
  const tokens = decorations
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  for (const token of tokens) {
    if (token === `tag: v${base}` || token === `tag: ${base}`) {
      return true;
    }
    if (token === "HEAD -> master" || token === "HEAD -> main") {
      return true;
    }
  }
  return false;
}

export function resolveDevVersionFromGitInfo(baseVersion: string, git: GitHeadInfo): string {
  const base = baseVersion.trim();
  if (!base || base.includes("-")) {
    return base;
  }

  if (isReleaseRefDecorated(base, git.decorations)) {
    return base;
  }

  const subject = git.subject.trim();
  const wipMatch = WIP_SUBJECT_RE.exec(subject);
  if (wipMatch?.[1]) {
    return wipMatch[1];
  }

  if (git.matchesReleaseTree === true || subject === base || subject === `v${base}`) {
    return base;
  }

  return `${base}-wip`;
}

function readGitTreeHash(pkgRoot: string, ref: string): string | undefined {
  try {
    const res = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{tree}`], {
      cwd: pkgRoot,
      encoding: "utf-8",
      timeout: 1500,
      windowsHide: true
    });
    if (res.status !== 0 || typeof res.stdout !== "string") {
      return undefined;
    }
    const tree = res.stdout.trim();
    return tree.length > 0 ? tree : undefined;
  } catch {
    return undefined;
  }
}

function readGitHeadInfo(pkgRoot: string, baseVersion: string): GitHeadInfo | undefined {
  if (!existsSync(join(pkgRoot, ".git"))) {
    return undefined;
  }
  try {
    const res = spawnSync(
      "git",
      ["log", "-n", "1", "--decorate=short", "--format=%D%x1f%T%x1f%s"],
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
    const decorations = (parts[0] ?? "").trim();
    const headTree = (parts[1] ?? "").trim();
    const subject = (parts[2] ?? "").trim();

    let matchesReleaseTree = false;
    if (
      headTree.length > 0 &&
      !baseVersion.includes("-") &&
      !isReleaseRefDecorated(baseVersion, decorations) &&
      !WIP_SUBJECT_RE.test(subject)
    ) {
      for (const ref of [`v${baseVersion}`, baseVersion, "master", "main"]) {
        if (readGitTreeHash(pkgRoot, ref) === headTree) {
          matchesReleaseTree = true;
          break;
        }
      }
    }

    return {
      decorations,
      subject,
      ...(matchesReleaseTree ? { matchesReleaseTree: true } : {})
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
  const gitInfo = readGitHeadInfo(pkgRoot, baseVersion);
  if (gitInfo) {
    return resolveDevVersionFromGitInfo(baseVersion, gitInfo);
  }
  return baseVersion;
}

export const PACKAGE_VERSION = readPackageVersion();
export const APP_VERSION = resolveAppVersion();
