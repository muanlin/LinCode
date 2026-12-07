/**
 * LinCode - 事务性更新应用器与快照回滚引擎 (Atomic Applier & Rollback)
 *
 * 职责：
 * 1. Manifest 模式（全量 / 下游子集）：暂存按需下载 → SHA-256 校验 → 备份快照 → 原子写入 → 更新锁文件 → 可选 tsc 校验与自动回滚；
 * 2. 冲突保护：支持 `write-upstream-sidecar`（默认，保留本地修改并写出 `.lincode-upstream` 参照文件）、`skip`、`keep-local`、`use-upstream`；
 * 3. Git 模式：工作树洁净校验 → `git fetch --tags` → 快进合并或切换 Tag；
 * 4. npm 包模式：识别包管理器并输出/执行升级命令，避免破坏 lockfile。
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fetchRemoteFiles } from "./github-client.ts";
import { writeFrameworkLock } from "./detector.ts";
import {
  assertSafeRelativePath,
  FRAMEWORK_LOCK_REL_PATH,
  UPDATE_BACKUP_REL_DIR,
  UPDATE_STAGING_REL_DIR,
  type FrameworkLockFile,
  type ManagedFileRecord
} from "./manifest.ts";
import type { PlannedFileOperation, UpdateConflictStrategy, UpdatePlan } from "./planner.ts";

export const UPSTREAM_SIDECAR_SUFFIX = ".lincode-upstream";

export interface BackupFileEntry {
  readonly localRelPath: string;
  readonly backupRelPath: string;
}

export interface UpdateBackupManifest {
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly targetTag: string;
  readonly createdAt: string;
  readonly backedUpFiles: readonly BackupFileEntry[];
  readonly addedFiles: readonly string[];
  readonly sidecarFiles: readonly string[];
  readonly previousLockJson: string | null;
}

export interface ApplyManifestResult {
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly targetTag: string;
  readonly backupDir?: string | undefined;
  readonly backupId?: string | undefined;
  readonly addedFiles: readonly string[];
  readonly updatedFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly sidecarFiles: readonly string[];
  readonly skippedConflicts: readonly string[];
  readonly downloadedFileCount: number;
  readonly downloadedBytes: number;
  readonly typecheckPassed?: boolean | undefined;
  readonly rolledBack?: boolean | undefined;
  readonly warnings: readonly string[];
}

export interface RollbackResult {
  readonly rolledBack: boolean;
  readonly backupId?: string | undefined;
  readonly restoredFromVersion?: string | undefined;
  readonly revertedToVersion?: string | undefined;
  readonly restoredFiles: readonly string[];
  readonly removedAddedFiles: readonly string[];
  readonly removedSidecarFiles: readonly string[];
  readonly message: string;
}

export interface GitCommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
  timeoutMs: number
) => GitCommandResult;

export interface ApplyGitUpdateResult {
  readonly applied: boolean;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly targetTag: string;
  readonly strategy: "ff-merge" | "checkout-tag" | "pull-ff" | "skipped";
  readonly message: string;
  readonly rebuiltDist?: boolean | undefined;
}

function assertContainedPath(projectRoot: string, relPath: string): string {
  const safeRel = assertSafeRelativePath(relPath, "目标文件路径");
  const absRoot = resolve(projectRoot);
  const absTarget = resolve(absRoot, safeRel);
  const relBack = relative(absRoot, absTarget);
  if (relBack === "" || relBack.startsWith("..") || isAbsolute(relBack)) {
    throw new Error(`安全校验拒绝: 目标路径 '${relPath}' 越出项目根目录`);
  }
  return absTarget;
}

function defaultGitRunner(args: readonly string[], cwd: string, timeoutMs: number): GitCommandResult {
  const res = spawnSync("git", [...args], {
    cwd,
    encoding: "utf-8",
    timeout: timeoutMs,
    windowsHide: true
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? ""
  };
}

function runProjectTypecheck(projectRoot: string): { ok: boolean; output: string } {
  const tscBin = resolve(projectRoot, "node_modules", "typescript", "bin", "tsc");
  const tsconfig = resolve(projectRoot, "tsconfig.json");
  if (!existsSync(tscBin) || !existsSync(tsconfig)) {
    return { ok: true, output: "跳过类型校验（未检测到本地 typescript 或 tsconfig.json）" };
  }
  const res = spawnSync(process.execPath, [tscBin, "--noEmit"], {
    cwd: projectRoot,
    encoding: "utf-8",
    timeout: 60000,
    windowsHide: true
  });
  const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim();
  return {
    ok: res.status === 0,
    output: combined
  };
}

function makeBackupId(fromVersion: string, toVersion: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeFrom = fromVersion.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeTo = toVersion.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${stamp}_v${safeFrom}_to_v${safeTo}`;
}

/**
 * 事务性应用 Manifest 更新计划（仅下载实际发生变更的子集文件，自动备份与按需回滚）。
 */
export async function applyManifestPlan(options: {
  readonly projectRoot: string;
  readonly lock: FrameworkLockFile;
  readonly plan: UpdatePlan;
  readonly conflictStrategy?: UpdateConflictStrategy | undefined;
  readonly dryRun?: boolean | undefined;
  readonly verifyTypecheck?: boolean | undefined;
  readonly autoRollbackOnVerifyFailure?: boolean | undefined;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}): Promise<ApplyManifestResult> {
  const absRoot = resolve(options.projectRoot);
  const { lock, plan } = options;
  const strategy: UpdateConflictStrategy = options.conflictStrategy ?? "write-upstream-sidecar";
  const warnings: string[] = [];

  const toAdd: PlannedFileOperation[] = [];
  const toUpdate: PlannedFileOperation[] = [];
  const toDelete: PlannedFileOperation[] = [];
  const toSidecar: PlannedFileOperation[] = [];
  const skippedConflicts: PlannedFileOperation[] = [];

  for (const op of plan.operations) {
    if (op.action === "unchanged") {
      continue;
    }
    if (op.action === "add") {
      toAdd.push(op);
      continue;
    }
    if (op.action === "update") {
      toUpdate.push(op);
      continue;
    }
    if (op.action === "delete") {
      toDelete.push(op);
      continue;
    }
    // conflict 分类处理
    if (strategy === "use-upstream") {
      if (op.remoteSha256) {
        toUpdate.push(op);
      } else {
        toDelete.push(op);
      }
    } else if (strategy === "write-upstream-sidecar" && op.remoteSha256) {
      toSidecar.push(op);
      skippedConflicts.push(op);
    } else {
      skippedConflicts.push(op);
    }
  }

  const downloadQueue: { upstreamPath: string; expectedSha256: string }[] = [];
  const queuedSet = new Set<string>();
  for (const op of [...toAdd, ...toUpdate, ...toSidecar]) {
    if (op.remoteSha256 && !queuedSet.has(op.upstreamPath)) {
      queuedSet.add(op.upstreamPath);
      downloadQueue.push({
        upstreamPath: op.upstreamPath,
        expectedSha256: op.remoteSha256
      });
    }
  }

  if (options.dryRun) {
    return {
      applied: false,
      dryRun: true,
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      targetTag: plan.targetTag,
      addedFiles: toAdd.map((o) => o.localRelPath),
      updatedFiles: toUpdate.map((o) => o.localRelPath),
      deletedFiles: toDelete.map((o) => o.localRelPath),
      sidecarFiles: toSidecar.map((o) => `${o.localRelPath}${UPSTREAM_SIDECAR_SUFFIX}`),
      skippedConflicts: skippedConflicts.map((o) => o.localRelPath),
      downloadedFileCount: downloadQueue.length,
      downloadedBytes: plan.summary.totalDownloadBytes,
      warnings
    };
  }

  if (
    toAdd.length === 0 &&
    toUpdate.length === 0 &&
    toDelete.length === 0 &&
    toSidecar.length === 0
  ) {
    // 无文件变更，但若版本号或模块闭包更新且无冲突，同步刷新锁文件版本号
    if (skippedConflicts.length === 0 && lock.version !== plan.toVersion) {
      const refreshedLock: FrameworkLockFile = {
        ...lock,
        version: plan.toVersion,
        modules: [...plan.resolvedModules],
        updatedAt: new Date().toISOString()
      };
      await writeFrameworkLock(absRoot, refreshedLock);
    }
    return {
      applied: skippedConflicts.length === 0,
      dryRun: false,
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      targetTag: plan.targetTag,
      addedFiles: [],
      updatedFiles: [],
      deletedFiles: [],
      sidecarFiles: [],
      skippedConflicts: skippedConflicts.map((o) => o.localRelPath),
      downloadedFileCount: 0,
      downloadedBytes: 0,
      warnings
    };
  }

  // 1. 仅拉取差量队列中的文件，并在内存中完成 SHA-256 完整性校验
  const { downloaded, totalBytes } = await fetchRemoteFiles({
    repo: lock.upstream.repo,
    tag: plan.targetTag,
    files: downloadQueue,
    mirrorBaseUrl: lock.upstream.mirrorBaseUrl,
    token: options.token,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl
  });

  const contentMap = new Map<string, Buffer>();
  for (const item of downloaded) {
    contentMap.set(item.upstreamPath, item.content);
  }

  // 2. 写入临时暂存区（确保所有文件先完整落盘再开始替换）
  const backupId = makeBackupId(plan.fromVersion, plan.toVersion);
  const stagingDir = resolve(absRoot, UPDATE_STAGING_REL_DIR, backupId);
  await mkdir(stagingDir, { recursive: true });

  const backupDir = resolve(absRoot, UPDATE_BACKUP_REL_DIR, backupId);
  const backupFilesRoot = resolve(backupDir, "files");
  await mkdir(backupFilesRoot, { recursive: true });

  const lockAbsPath = resolve(absRoot, FRAMEWORK_LOCK_REL_PATH);
  const previousLockJson = existsSync(lockAbsPath)
    ? await readFile(lockAbsPath, "utf-8")
    : null;

  const backedUpFiles: BackupFileEntry[] = [];
  const addedFiles: string[] = [];
  const updatedFiles: string[] = [];
  const deletedFiles: string[] = [];
  const sidecarFiles: string[] = [];

  try {
    for (const item of downloaded) {
      const stagedPath = resolve(stagingDir, item.upstreamPath);
      await mkdir(dirname(stagedPath), { recursive: true });
      await writeFile(stagedPath, item.content);
    }

    // 3. 备份即将被覆盖或删除的本地文件
    for (const op of [...toUpdate, ...toDelete]) {
      const targetAbs = assertContainedPath(absRoot, op.localRelPath);
      if (existsSync(targetAbs)) {
        const backupAbs = resolve(backupFilesRoot, op.localRelPath);
        await mkdir(dirname(backupAbs), { recursive: true });
        await cp(targetAbs, backupAbs);
        backedUpFiles.push({
          localRelPath: op.localRelPath,
          backupRelPath: `files/${op.localRelPath}`
        });
      }
    }

    // 4. 先写出备份元数据，确保即便写入阶段中断也能完整回滚
    const backupManifest: UpdateBackupManifest = {
      schemaVersion: 1,
      backupId,
      fromVersion: plan.fromVersion,
      toVersion: plan.toVersion,
      targetTag: plan.targetTag,
      createdAt: new Date().toISOString(),
      backedUpFiles,
      addedFiles: toAdd.map((o) => o.localRelPath),
      sidecarFiles: toSidecar.map((o) => `${o.localRelPath}${UPSTREAM_SIDECAR_SUFFIX}`),
      previousLockJson
    };
    await writeFile(
      resolve(backupDir, "backup-manifest.json"),
      `${JSON.stringify(backupManifest, null, 2)}\n`,
      "utf-8"
    );

    // 5. 应用新增、更新、删除与冲突参照文件
    for (const op of toAdd) {
      const targetAbs = assertContainedPath(absRoot, op.localRelPath);
      const buf = contentMap.get(op.upstreamPath);
      if (!buf) {
        throw new Error(`内部错误: 暂存区缺少新增文件 '${op.upstreamPath}'`);
      }
      await mkdir(dirname(targetAbs), { recursive: true });
      await writeFile(targetAbs, buf);
      addedFiles.push(op.localRelPath);
    }

    for (const op of toUpdate) {
      const targetAbs = assertContainedPath(absRoot, op.localRelPath);
      const buf = contentMap.get(op.upstreamPath);
      if (!buf) {
        throw new Error(`内部错误: 暂存区缺少更新文件 '${op.upstreamPath}'`);
      }
      await mkdir(dirname(targetAbs), { recursive: true });
      await writeFile(targetAbs, buf);
      updatedFiles.push(op.localRelPath);
    }

    for (const op of toDelete) {
      const targetAbs = assertContainedPath(absRoot, op.localRelPath);
      if (existsSync(targetAbs)) {
        await rm(targetAbs, { force: true });
        deletedFiles.push(op.localRelPath);
      }
    }

    for (const op of toSidecar) {
      const sidecarRel = `${op.localRelPath}${UPSTREAM_SIDECAR_SUFFIX}`;
      const sidecarAbs = assertContainedPath(absRoot, sidecarRel);
      const buf = contentMap.get(op.upstreamPath);
      if (!buf) {
        continue;
      }
      await mkdir(dirname(sidecarAbs), { recursive: true });
      await writeFile(sidecarAbs, buf);
      sidecarFiles.push(sidecarRel);
    }

    // 6. 重建并写入最新框架锁文件（保留冲突文件原有基准哈希，防止下次误判为未修改）
    const nextManaged: Record<string, ManagedFileRecord> = {};
    for (const op of plan.operations) {
      if (op.action === "delete") {
        continue;
      }
      if (op.action === "unchanged" && op.remoteSha256) {
        nextManaged[op.upstreamPath] = { sha256: op.remoteSha256, module: op.module };
        continue;
      }
      if ((op.action === "add" || op.action === "update") && op.remoteSha256) {
        nextManaged[op.upstreamPath] = { sha256: op.remoteSha256, module: op.module };
        continue;
      }
      if (op.action === "conflict") {
        if (strategy === "use-upstream") {
          if (op.remoteSha256) {
            nextManaged[op.upstreamPath] = { sha256: op.remoteSha256, module: op.module };
          }
        } else if (op.lockSha256) {
          nextManaged[op.upstreamPath] = { sha256: op.lockSha256, module: op.module };
        }
      }
    }

    const nextLock: FrameworkLockFile = {
      ...lock,
      version: plan.toVersion,
      modules: [...plan.resolvedModules],
      managedFiles: nextManaged,
      updatedAt: new Date().toISOString()
    };
    await writeFrameworkLock(absRoot, nextLock);
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }

  // 7. 可选类型检查并在失败时自动回滚
  let typecheckPassed: boolean | undefined;
  let rolledBack = false;
  if (options.verifyTypecheck) {
    const check = runProjectTypecheck(absRoot);
    typecheckPassed = check.ok;
    if (!check.ok) {
      warnings.push(`更新后类型校验失败:\n${check.output}`);
      if (options.autoRollbackOnVerifyFailure !== false) {
        await rollbackLastUpdate(absRoot);
        rolledBack = true;
        warnings.push("已自动回滚到更新前快照，避免破坏本地项目编译。");
      }
    }
  }

  if (skippedConflicts.length > 0) {
    warnings.push(
      `检测到 ${skippedConflicts.length} 个本地修改冲突文件，未覆盖您的修改` +
        (sidecarFiles.length > 0
          ? `（已写出 ${UPSTREAM_SIDECAR_SUFFIX} 上游参照文件供手工对比合并）`
          : "")
    );
  }

  return {
    applied: !rolledBack,
    dryRun: false,
    fromVersion: plan.fromVersion,
    toVersion: plan.toVersion,
    targetTag: plan.targetTag,
    backupDir,
    backupId,
    addedFiles,
    updatedFiles,
    deletedFiles,
    sidecarFiles,
    skippedConflicts: skippedConflicts.map((o) => o.localRelPath),
    downloadedFileCount: downloaded.length,
    downloadedBytes: totalBytes,
    ...(typecheckPassed !== undefined ? { typecheckPassed } : {}),
    ...(rolledBack ? { rolledBack } : {}),
    warnings
  };
}

/** 列出当前项目可用的更新备份快照（按时间倒序） */
export async function listUpdateBackups(projectRoot: string): Promise<UpdateBackupManifest[]> {
  const backupRoot = resolve(projectRoot, UPDATE_BACKUP_REL_DIR);
  if (!existsSync(backupRoot)) {
    return [];
  }
  const entries = await readdir(backupRoot, { withFileTypes: true });
  const manifests: UpdateBackupManifest[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const manifestPath = resolve(backupRoot, entry.name, "backup-manifest.json");
    if (!existsSync(manifestPath)) continue;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf-8")) as UpdateBackupManifest;
      if (parsed.schemaVersion === 1 && typeof parsed.backupId === "string") {
        manifests.push(parsed);
      }
    } catch {
      // 跳过损坏的备份元数据
    }
  }
  manifests.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return manifests;
}

/** 回滚最近一次（或指定 backupId 的）更新快照 */
export async function rollbackLastUpdate(
  projectRoot: string,
  backupId?: string
): Promise<RollbackResult> {
  const absRoot = resolve(projectRoot);
  const backups = await listUpdateBackups(absRoot);
  const target = backupId
    ? backups.find((b) => b.backupId === backupId)
    : backups[0];

  if (!target) {
    return {
      rolledBack: false,
      restoredFiles: [],
      removedAddedFiles: [],
      removedSidecarFiles: [],
      message: backupId ? `未找到备份快照 '${backupId}'` : "未发现可回滚的更新备份快照"
    };
  }

  const backupDir = resolve(absRoot, UPDATE_BACKUP_REL_DIR, target.backupId);
  const restoredFiles: string[] = [];
  const removedAddedFiles: string[] = [];
  const removedSidecarFiles: string[] = [];

  for (const entry of target.backedUpFiles) {
    const srcAbs = resolve(backupDir, entry.backupRelPath);
    const destAbs = assertContainedPath(absRoot, entry.localRelPath);
    if (existsSync(srcAbs)) {
      await mkdir(dirname(destAbs), { recursive: true });
      await cp(srcAbs, destAbs);
      restoredFiles.push(entry.localRelPath);
    }
  }

  for (const addedRel of target.addedFiles) {
    const targetAbs = assertContainedPath(absRoot, addedRel);
    if (existsSync(targetAbs)) {
      await rm(targetAbs, { force: true });
      removedAddedFiles.push(addedRel);
    }
  }

  for (const sidecarRel of target.sidecarFiles) {
    const targetAbs = assertContainedPath(absRoot, sidecarRel);
    if (existsSync(targetAbs)) {
      await rm(targetAbs, { force: true });
      removedSidecarFiles.push(sidecarRel);
    }
  }

  const lockAbsPath = resolve(absRoot, FRAMEWORK_LOCK_REL_PATH);
  if (target.previousLockJson !== null) {
    await mkdir(dirname(lockAbsPath), { recursive: true });
    await writeFile(lockAbsPath, target.previousLockJson, "utf-8");
  } else if (existsSync(lockAbsPath)) {
    await rm(lockAbsPath, { force: true });
  }

  await rm(backupDir, { recursive: true, force: true });

  return {
    rolledBack: true,
    backupId: target.backupId,
    restoredFromVersion: target.toVersion,
    revertedToVersion: target.fromVersion,
    restoredFiles,
    removedAddedFiles,
    removedSidecarFiles,
    message: `已成功回滚快照 ${target.backupId}（v${target.toVersion} → v${target.fromVersion}，还原 ${restoredFiles.length} 个文件，清理 ${removedAddedFiles.length} 个新增文件）`
  };
}

/**
 * Git 仓库源码态更新（要求工作树洁净，避免冲掉本地未提交改动）。
 */
export function applyGitUpdate(options: {
  readonly projectRoot: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly targetTag: string;
  readonly channel?: "stable" | "main" | undefined;
  readonly dryRun?: boolean | undefined;
  readonly rebuildDist?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly gitRunner?: GitCommandRunner | undefined;
}): ApplyGitUpdateResult {
  const absRoot = resolve(options.projectRoot);
  const runGit = options.gitRunner ?? defaultGitRunner;
  const timeoutMs = options.timeoutMs ?? 20000;

  const statusRes = runGit(["status", "--porcelain"], absRoot, 5000);
  if (statusRes.status !== 0) {
    return {
      applied: false,
      fromVersion: options.fromVersion,
      toVersion: options.toVersion,
      targetTag: options.targetTag,
      strategy: "skipped",
      message: `Git 状态检查失败: ${statusRes.stderr.trim() || "请确认已安装 git"}`
    };
  }

  if (statusRes.stdout.trim() !== "") {
    return {
      applied: false,
      fromVersion: options.fromVersion,
      toVersion: options.toVersion,
      targetTag: options.targetTag,
      strategy: "skipped",
      message:
        `检测到未提交的 Git 修改，已跳过自动更新至 v${options.toVersion}；请先 commit 或 stash 后运行 lincode --update`
    };
  }

  if (options.dryRun) {
    return {
      applied: false,
      fromVersion: options.fromVersion,
      toVersion: options.toVersion,
      targetTag: options.targetTag,
      strategy: options.channel === "main" ? "pull-ff" : "ff-merge",
      message: `[预览] Git 工作树洁净，将拉取并升级到 ${options.targetTag} (v${options.toVersion})`
    };
  }

  const fetchRes = runGit(["fetch", "--tags", "origin"], absRoot, timeoutMs);
  if (fetchRes.status !== 0) {
    return {
      applied: false,
      fromVersion: options.fromVersion,
      toVersion: options.toVersion,
      targetTag: options.targetTag,
      strategy: "skipped",
      message: `git fetch 失败: ${fetchRes.stderr.trim()}`
    };
  }

  let strategy: ApplyGitUpdateResult["strategy"] = "ff-merge";
  if (options.channel === "main") {
    strategy = "pull-ff";
    const pullRes = runGit(["pull", "--ff-only", "origin", "main"], absRoot, timeoutMs);
    if (pullRes.status !== 0) {
      return {
        applied: false,
        fromVersion: options.fromVersion,
        toVersion: options.toVersion,
        targetTag: options.targetTag,
        strategy: "skipped",
        message: `git pull --ff-only 失败: ${pullRes.stderr.trim()}`
      };
    }
  } else {
    // 优先尝试快进合并至目标 Tag（保持在当前分支），否则切换至目标 Tag
    const ffRes = runGit(["merge", "--ff-only", options.targetTag], absRoot, timeoutMs);
    if (ffRes.status !== 0) {
      strategy = "checkout-tag";
      const coRes = runGit(["checkout", options.targetTag], absRoot, timeoutMs);
      if (coRes.status !== 0) {
        return {
          applied: false,
          fromVersion: options.fromVersion,
          toVersion: options.toVersion,
          targetTag: options.targetTag,
          strategy: "skipped",
          message: `切换至标签 '${options.targetTag}' 失败: ${coRes.stderr.trim()}`
        };
      }
    }
  }

  // 若已存在编译产物 dist/ 且存在构建脚本，则触发同步重编
  let rebuiltDist = false;
  const distDir = resolve(absRoot, "dist");
  const buildScript = resolve(absRoot, "scripts", "build.mjs");
  if (options.rebuildDist !== false && existsSync(distDir) && existsSync(buildScript)) {
    const buildRes = spawnSync(process.execPath, [buildScript], {
      cwd: absRoot,
      encoding: "utf-8",
      timeout: 60000,
      windowsHide: true
    });
    rebuiltDist = buildRes.status === 0;
  }

  return {
    applied: true,
    fromVersion: options.fromVersion,
    toVersion: options.toVersion,
    targetTag: options.targetTag,
    strategy,
    rebuiltDist,
    message: `已通过 Git (${strategy}) 将 LinCode 从 v${options.fromVersion} 更新至 v${options.toVersion} (${options.targetTag})`
  };
}

/** 构造 npm 包态对应的推荐升级命令 */
export function buildNpmUpgradeCommand(projectRoot: string, targetVersion: string): string {
  const normalized = projectRoot.replace(/\\/g, "/").toLowerCase();
  const looksGlobal =
    normalized.includes("/npm/node_modules/") ||
    normalized.includes("/lib/node_modules/") ||
    normalized.includes("/pnpm/global/");
  return looksGlobal
    ? `npm install -g lincode@${targetVersion}`
    : `npm install lincode@${targetVersion}`;
}
