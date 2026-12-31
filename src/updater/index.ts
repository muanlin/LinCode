/**
 * LinCode - 通用参数化更新器 (lincode/updater)
 *
 * 为 LinCode 自身及下游产品（如 LinEDA）提供统一的版本检测与更新底座：
 * - 支持双版本检测（产品自身 GitHub Releases + 可选底层框架 repo）；
 * - 支持 SEA 单文件可执行程序 PE/SHA-256 校验与 .old 原子替换；
 * - 支持 npm / git / source / rely（下游依赖包）统一更新与 dryRun 预览。
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { isSeaRuntime } from "../core/sea-assets.ts";
import { resolveLinCodePackageRoot } from "../core/package-root.ts";
import { compareSemver, parseSemver } from "../core/semver.ts";
import { APP_VERSION } from "../version.ts";
import type {
  UpdaterCheckSummary,
  UpdaterInstallMode,
  UpdaterRunSummary
} from "../contracts/services/runtime-ext.ts";

export interface UpdaterHostConfig {
  readonly productName?: string | undefined;
  readonly currentVersion?: string | undefined;
  readonly repo?: string | undefined;
  readonly packageName?: string | undefined;
  readonly seaAssetPrefix?: string | undefined;
  readonly frameworkName?: string | undefined;
  readonly frameworkRepo?: string | undefined;
  readonly frameworkVersion?: string | undefined;
  readonly projectRoot?: string | undefined;
  readonly cacheFile?: string | undefined;
  readonly cacheTtlMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

interface ReleaseMeta {
  readonly tag: string;
  readonly version: string;
  readonly url?: string | undefined;
  readonly notes?: string | undefined;
  readonly publishedAt?: string | undefined;
}

interface CachePayload {
  readonly checkedAt: number;
  readonly repo: string;
  readonly release: ReleaseMeta;
  readonly frameworkRelease?: ReleaseMeta | undefined;
}

const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RELEASE_NOTES_CHARS = 8_000;
const RELEASE_FOOTER_MARKER = "<!-- lincode-release-footer -->";

export function sanitizeReleaseNotes(
  rawBody: string,
  maxChars = DEFAULT_MAX_RELEASE_NOTES_CHARS
): string {
  let text = rawBody.replace(/\r\n?/g, "\n");
  const markerIdx = text.indexOf(RELEASE_FOOTER_MARKER);
  if (markerIdx !== -1) {
    text = text.slice(0, markerIdx).replace(/(?:\n|^)---\s*$/, "");
  }
  text = text.replace(/(?:^|\n)(?:---\s*\n+)?###\s+Code signing policy[\s\S]*$/i, "");
  text = text.trim();
  if (text.length > maxChars) {
    return `${text.slice(0, maxChars).trimEnd()}\n…`;
  }
  return text;
}

export function resolveSeaAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  prefix = "lincode"
): string {
  const plat = platform === "win32" ? "win" : platform;
  const ext = platform === "win32" ? ".exe" : "";
  return `${prefix}-${plat}-${arch}${ext}`;
}

export function detectInstallMode(
  projectRoot = resolveLinCodePackageRoot(import.meta.url),
  isSea = isSeaRuntime()
): UpdaterInstallMode {
  if (isSea) return "sea";
  const norm = projectRoot.replace(/\\/g, "/");
  if (norm.includes("/node_modules/") || norm.endsWith("/node_modules")) return "npm";
  if (existsSync(join(projectRoot, ".git"))) return "git";
  return "source";
}

function normalizeTagVersion(tag: string): string {
  return tag.trim().replace(/^v/i, "");
}

function defaultCachePath(repo: string): string {
  const safe = repo.replace(/[^a-zA-Z0-9._-]/g, "_");
  return join(homedir(), ".lincode", "cache", `update-${safe}.json`);
}

async function fetchLatestRelease(
  repo: string,
  fetchFn: typeof fetch,
  timeoutMs: number
): Promise<ReleaseMeta> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "lincode-updater" },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`GitHub Releases 请求失败 (HTTP ${res.status})`);
    const data = (await res.json()) as Record<string, unknown>;
    const tag = typeof data["tag_name"] === "string" ? data["tag_name"].trim() : "";
    if (!tag) throw new Error("Release 响应缺少 tag_name");
    const notes = typeof data["body"] === "string" ? sanitizeReleaseNotes(data["body"]) : "";
    const publishedAt =
      typeof data["published_at"] === "string" && data["published_at"].trim()
        ? data["published_at"].trim()
        : undefined;
    return {
      tag,
      version: normalizeTagVersion(tag),
      ...(typeof data["html_url"] === "string" ? { url: data["html_url"] } : {}),
      ...(notes ? { notes } : {}),
      ...(publishedAt ? { publishedAt } : {})
    };
  } finally {
    clearTimeout(timer);
  }
}

function isNewer(candidate: string, current: string): boolean {
  try {
    const pc = parseSemver(current);
    const pr = parseSemver(candidate);
    if (
      pc &&
      pr &&
      pr.prerelease.length === 0 &&
      pc.prerelease.length > 0 &&
      (pc.prerelease[0] === "wip" || pc.prerelease[0] === "dev") &&
      pr.major === pc.major &&
      pr.minor === pc.minor &&
      pr.patch === pc.patch
    ) {
      return false;
    }
    return compareSemver(candidate, current) > 0;
  } catch {
    return candidate !== current;
  }
}

export async function checkForUpdates(
  options: UpdaterHostConfig & { readonly forceCheck?: boolean | undefined } = {}
): Promise<UpdaterCheckSummary> {
  const productName = options.productName ?? "LinCode";
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const repo = options.repo ?? "muanlin/LinCode";
  const projectRoot = options.projectRoot ?? process.cwd();
  const installMode = detectInstallMode(projectRoot);
  const fetchFn = options.fetchImpl ?? fetch;
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cachePath = options.cacheFile ?? defaultCachePath(repo);

  if (!options.forceCheck && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(await readFile(cachePath, "utf-8")) as CachePayload;
      if (cached.repo === repo && Date.now() - cached.checkedAt < ttl && cached.release?.version) {
        const fw = cached.frameworkRelease;
        return {
          ok: true,
          productName,
          installMode,
          repo,
          currentVersion,
          latestVersion: cached.release.version,
          targetTag: cached.release.tag,
          releaseUrl: cached.release.url,
          releaseNotes: cached.release.notes,
          ...(cached.release.publishedAt ? { publishedAt: cached.release.publishedAt } : {}),
          hasUpdate: isNewer(cached.release.version, currentVersion),
          fromCache: true,
          ...(options.frameworkName ? { frameworkName: options.frameworkName } : {}),
          ...(options.frameworkRepo ? { frameworkRepo: options.frameworkRepo } : {}),
          ...(options.frameworkVersion ? { frameworkCurrentVersion: options.frameworkVersion } : {}),
          ...(fw && options.frameworkVersion
            ? {
                frameworkLatestVersion: fw.version,
                ...(fw.url ? { frameworkReleaseUrl: fw.url } : {}),
                ...(fw.notes ? { frameworkReleaseNotes: fw.notes } : {}),
                ...(fw.publishedAt ? { frameworkPublishedAt: fw.publishedAt } : {}),
                hasFrameworkUpdate: isNewer(fw.version, options.frameworkVersion)
              }
            : {})
        };
      }
    } catch {
      // 忽略损坏缓存并重新拉取
    }
  }

  try {
    const [release, frameworkRelease] = await Promise.all([
      fetchLatestRelease(repo, fetchFn, timeoutMs),
      options.frameworkRepo && options.frameworkVersion
        ? fetchLatestRelease(options.frameworkRepo, fetchFn, timeoutMs).catch(() => undefined)
        : Promise.resolve(undefined)
    ]);
    try {
      await mkdir(dirname(cachePath), { recursive: true });
      const payload: CachePayload = { checkedAt: Date.now(), repo, release, frameworkRelease };
      await writeFile(cachePath, JSON.stringify(payload, null, 2), "utf-8");
    } catch {
      // 只读环境忽略缓存写入失败
    }
    return {
      ok: true,
      productName,
      installMode,
      repo,
      currentVersion,
      latestVersion: release.version,
      targetTag: release.tag,
      releaseUrl: release.url,
      releaseNotes: release.notes,
      ...(release.publishedAt ? { publishedAt: release.publishedAt } : {}),
      hasUpdate: isNewer(release.version, currentVersion),
      fromCache: false,
      ...(options.frameworkName ? { frameworkName: options.frameworkName } : {}),
      ...(options.frameworkRepo ? { frameworkRepo: options.frameworkRepo } : {}),
      ...(options.frameworkVersion ? { frameworkCurrentVersion: options.frameworkVersion } : {}),
      ...(frameworkRelease && options.frameworkVersion
        ? {
            frameworkLatestVersion: frameworkRelease.version,
            ...(frameworkRelease.url ? { frameworkReleaseUrl: frameworkRelease.url } : {}),
            ...(frameworkRelease.notes ? { frameworkReleaseNotes: frameworkRelease.notes } : {}),
            ...(frameworkRelease.publishedAt ? { frameworkPublishedAt: frameworkRelease.publishedAt } : {}),
            hasFrameworkUpdate: isNewer(frameworkRelease.version, options.frameworkVersion)
          }
        : {})
    };
  } catch (err: unknown) {
    return {
      ok: false,
      productName,
      installMode,
      repo,
      currentVersion,
      hasUpdate: false,
      fromCache: false,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export type UpdaterProgressStepId = "check" | "download" | "verify" | "install" | "restart";

export interface UpdaterProgressEvent {
  readonly stepId: UpdaterProgressStepId;
  readonly phase: string;
  readonly percent?: number | undefined;
  readonly detail?: string | undefined;
}

export type UpdaterProgressCallback = (event: UpdaterProgressEvent) => void;

export interface SeaBinaryUpdateOptions {
  readonly repo: string;
  readonly tag: string;
  readonly assetPrefix?: string | undefined;
  readonly execPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onProgress?: UpdaterProgressCallback | undefined;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function applySeaBinaryUpdate(options: SeaBinaryUpdateOptions): Promise<UpdaterRunSummary> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const execPath = options.execPath ?? process.execPath;
  const assetName = resolveSeaAssetName(platform, arch, options.assetPrefix ?? "lincode");
  const downloadUrl = `https://github.com/${options.repo}/releases/download/${options.tag}/${assetName}`;

  if (options.dryRun) {
    return { ok: true, updated: false, installMode: "sea", message: `[dry-run] 将下载并替换 ${assetName} (${downloadUrl})` };
  }

  options.onProgress?.({ stepId: "download", phase: `正在下载 ${assetName}…`, percent: 0 });

  const fetchFn = options.fetchImpl ?? fetch;
  const res = await fetchFn(downloadUrl, { headers: { "User-Agent": "lincode-updater" } });
  if (!res.ok) {
    return { ok: false, updated: false, installMode: "sea", message: `下载 ${assetName} 失败 (HTTP ${res.status})` };
  }

  let buf: Buffer;
  const contentLengthHeader = res.headers.get("content-length");
  const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    let lastEmitMs = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      chunks.push(value);
      received += value.byteLength;
      const now = Date.now();
      if (now - lastEmitMs >= 150) {
        lastEmitMs = now;
        const pct = totalBytes > 0 ? Math.min(99, Math.round((received / totalBytes) * 100)) : undefined;
        const detail = totalBytes > 0
          ? `${formatByteSize(received)} / ${formatByteSize(totalBytes)}`
          : formatByteSize(received);
        options.onProgress?.({
          stepId: "download",
          phase: `正在下载 ${assetName}…`,
          ...(pct !== undefined ? { percent: pct } : {}),
          detail
        });
      }
    }
    buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    const finalDetail = totalBytes > 0
      ? `${formatByteSize(received)} / ${formatByteSize(totalBytes)}`
      : formatByteSize(received);
    options.onProgress?.({
      stepId: "download",
      phase: `下载完成 ${assetName}`,
      percent: 100,
      detail: finalDetail
    });
  } else {
    buf = Buffer.from(await res.arrayBuffer());
    options.onProgress?.({
      stepId: "download",
      phase: `下载完成 ${assetName}`,
      percent: 100,
      detail: formatByteSize(buf.byteLength)
    });
  }

  options.onProgress?.({ stepId: "verify", phase: "正在校验文件完整性…" });
  if (platform === "win32" && (buf.length < 2 || buf[0] !== 0x4d || buf[1] !== 0x5a)) {
    return { ok: false, updated: false, installMode: "sea", message: `校验失败: ${assetName} 不是有效的 Windows PE 可执行文件` };
  }
  if (options.expectedSha256) {
    const actual = createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actual !== options.expectedSha256.trim().toLowerCase()) {
      return { ok: false, updated: false, installMode: "sea", message: `SHA-256 校验失败: 期望 ${options.expectedSha256}, 实际 ${actual}` };
    }
  }

  options.onProgress?.({ stepId: "install", phase: `正在安装替换 ${assetName}…` });
  const tmpPath = `${execPath}.new`;
  const oldPath = `${execPath}.old`;
  await writeFile(tmpPath, buf);
  if (existsSync(execPath)) {
    await rename(execPath, oldPath);
  }
  try {
    await rename(tmpPath, execPath);
  } catch (err) {
    if (existsSync(oldPath) && !existsSync(execPath)) {
      await rename(oldPath, execPath);
    }
    throw err;
  }
  options.onProgress?.({ stepId: "restart", phase: "安装完成，准备重启生效…" });
  return { ok: true, updated: true, installMode: "sea", message: `已更新 ${assetName} 到 ${options.tag}，重启后生效` };
}

function runNpmInstallAsync(pkgSpec: string, cwd: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "npm.cmd" : "npm";
    const child = spawn(cmd, ["install", "-g", pkgSpec], {
      cwd,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += String(chunk); });
    child.on("error", (err) => resolve({ status: 1, stdout, stderr: stderr || err.message }));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function runGitCommandAsync(
  args: readonly string[],
  cwd: string
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer | string) => { stdout += String(chunk); });
    child.stderr?.on("data", (chunk: Buffer | string) => { stderr += String(chunk); });
    child.on("error", (err) => resolve({ status: 1, stdout, stderr: stderr || err.message }));
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

export async function runUpdate(
  options: UpdaterHostConfig & {
    readonly target?: "full" | "rely" | undefined;
    readonly targetTag?: string | undefined;
    readonly dryRun?: boolean | undefined;
    readonly onProgress?: UpdaterProgressCallback | undefined;
  } = {}
): Promise<UpdaterRunSummary> {
  const projectRoot = options.projectRoot ?? resolveLinCodePackageRoot(import.meta.url);
  const mode = detectInstallMode(projectRoot);
  const pkgName = options.packageName ?? "lincode";

  if (options.target === "rely" && options.frameworkRepo) {
    options.onProgress?.({ stepId: "check", phase: "正在检查框架最新版本…" });
    const fwCheck = await checkForUpdates({
      productName: options.frameworkName ?? "LinCode",
      currentVersion: options.frameworkVersion ?? APP_VERSION,
      repo: options.frameworkRepo,
      forceCheck: true,
      fetchImpl: options.fetchImpl
    });
    if (!fwCheck.ok) return { ok: false, updated: false, installMode: mode, message: fwCheck.error ?? "框架版本探测失败" };
    if (!fwCheck.hasUpdate) return { ok: true, updated: false, installMode: mode, message: `底层框架已是最新 v${fwCheck.currentVersion}` };
    const cmd = `npm install ${options.frameworkName?.toLowerCase() ?? "lincode"}@${fwCheck.latestVersion}`;
    options.onProgress?.({ stepId: "install", phase: `已检测到框架 v${fwCheck.latestVersion}` });
    return {
      ok: true,
      updated: false,
      installMode: mode,
      message: options.dryRun
        ? `[dry-run] 发现底层框架新版本 v${fwCheck.latestVersion}，可执行: ${cmd}`
        : `发现底层框架新版本 v${fwCheck.latestVersion}，请在项目目录执行: ${cmd}`
    };
  }

  if (mode === "sea") {
    let tag = options.targetTag;
    if (!tag) {
      options.onProgress?.({ stepId: "check", phase: "正在检查最新版本…" });
      const check = await checkForUpdates({ ...options, forceCheck: true });
      if (!check.ok || !check.targetTag) return { ok: false, updated: false, installMode: "sea", message: check.error ?? "未找到最新 Release" };
      if (!check.hasUpdate) return { ok: true, updated: false, installMode: "sea", message: `当前已是最新版本 v${check.currentVersion}` };
      tag = check.targetTag;
    }
    return applySeaBinaryUpdate({
      repo: options.repo ?? "muanlin/LinCode",
      tag,
      assetPrefix: options.seaAssetPrefix ?? "lincode",
      dryRun: options.dryRun,
      fetchImpl: options.fetchImpl,
      onProgress: options.onProgress
    });
  }

  if (mode === "npm") {
    if (options.dryRun) {
      return { ok: true, updated: false, installMode: "npm", message: `[dry-run] 将执行: npm install -g ${pkgName}@latest` };
    }
    options.onProgress?.({ stepId: "install", phase: `正在通过 npm 更新 ${pkgName}@latest…` });
    const res = await runNpmInstallAsync(`${pkgName}@latest`, projectRoot);
    return res.status === 0
      ? { ok: true, updated: true, installMode: "npm", message: `已通过 npm 更新 ${pkgName}@latest` }
      : { ok: false, updated: false, installMode: "npm", message: `npm 更新失败: ${(res.stderr || res.stdout || "").trim()}` };
  }

  if (mode === "git") {
    if (options.dryRun) {
      return {
        ok: true,
        updated: false,
        installMode: "git",
        message: "[dry-run] 将检查工作区并执行: git fetch --tags && git pull --ff-only"
      };
    }
    options.onProgress?.({ stepId: "check", phase: "正在检查 Git 工作区状态…" });
    const statusRes = await runGitCommandAsync(["status", "--porcelain"], projectRoot);
    if (statusRes.status !== 0) {
      return {
        ok: false,
        updated: false,
        installMode: "git",
        message: `检查 Git 状态失败: ${(statusRes.stderr || statusRes.stdout || "").trim()}`
      };
    }
    if (statusRes.stdout.trim() !== "") {
      return {
        ok: false,
        updated: false,
        installMode: "git",
        message: "当前 Git 工作区存在未提交改动，无法自动更新；请先提交或暂存后再试"
      };
    }

    const beforeHeadRes = await runGitCommandAsync(["rev-parse", "HEAD"], projectRoot);
    const beforeHead = beforeHeadRes.status === 0 ? beforeHeadRes.stdout.trim() : "";

    options.onProgress?.({ stepId: "download", phase: "正在拉取远端更新 (git fetch --tags)…", percent: 25 });
    const fetchRes = await runGitCommandAsync(["fetch", "--tags"], projectRoot);
    if (fetchRes.status !== 0) {
      return {
        ok: false,
        updated: false,
        installMode: "git",
        message: `git fetch 失败: ${(fetchRes.stderr || fetchRes.stdout || "").trim()}`
      };
    }

    options.onProgress?.({ stepId: "verify", phase: "正在检查当前分支是否可快进更新…", percent: 60 });
    options.onProgress?.({ stepId: "install", phase: "正在快进更新源码 (git pull --ff-only)…", percent: 80 });
    const pullRes = await runGitCommandAsync(["pull", "--ff-only"], projectRoot);
    if (pullRes.status !== 0) {
      return {
        ok: false,
        updated: false,
        installMode: "git",
        message: "无法自动快进更新（当前分支可能与远端分叉或未设置上游分支），请手动执行 git pull"
      };
    }

    const afterHeadRes = await runGitCommandAsync(["rev-parse", "HEAD"], projectRoot);
    const afterHead = afterHeadRes.status === 0 ? afterHeadRes.stdout.trim() : "";
    if (beforeHead && afterHead && beforeHead === afterHead) {
      return {
        ok: true,
        updated: false,
        installMode: "git",
        message: "当前 Git 分支已是最新"
      };
    }

    options.onProgress?.({ stepId: "restart", phase: "源码更新完成，准备重启生效…", percent: 100 });
    return {
      ok: true,
      updated: true,
      installMode: "git",
      message: "已通过 git pull --ff-only 更新源码，重启后生效"
    };
  }

  return {
    ok: true,
    updated: false,
    installMode: mode,
    message: `当前为源码模式，请通过 git pull 或 npm install -g ${pkgName}@latest 更新`
  };
}

export function formatUpdateCheckLines(summary: UpdaterCheckSummary): string[] {
  if (!summary.ok) return [`[update] 检查 ${summary.productName} 更新失败: ${summary.error ?? "未知错误"}`];
  const lines = [
    summary.hasUpdate
      ? `[update] 发现 ${summary.productName} 新版本: v${summary.currentVersion} → v${summary.latestVersion}${summary.releaseUrl ? ` (${summary.releaseUrl})` : ""}`
      : `[update] ${summary.productName} 当前已是最新版本: v${summary.currentVersion} (模式: ${summary.installMode})`
  ];
  if (summary.frameworkName && summary.frameworkCurrentVersion && summary.frameworkLatestVersion) {
    lines.push(
      summary.hasFrameworkUpdate
        ? `[update] 发现底层框架 ${summary.frameworkName} 新版本: v${summary.frameworkCurrentVersion} → v${summary.frameworkLatestVersion}`
        : `[update] 底层框架 ${summary.frameworkName} 当前已是最新: v${summary.frameworkCurrentVersion}`
    );
  }
  return lines;
}

export function formatUpdateResultLines(summary: UpdaterRunSummary): string[] {
  return [`[update] ${summary.ok ? "✓" : "✗"} ${summary.message}`];
}
