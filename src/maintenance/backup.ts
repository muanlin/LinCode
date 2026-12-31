/**
 * LinCode - 备份、完整性校验、兼容性核对、选择性恢复与安全清理引擎
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  assertContainedTargetPath,
  assertSafeArchiveRelPath,
  atomicWriteBuffer,
  decryptCredentialsPayload,
  encryptCredentialsPayload,
  resolveConflictRenamePath,
  sha256Hex,
  SnapshotTransaction,
  withMaintenanceLock
} from "./fs-safe.ts";
import {
  CATEGORY_METADATA,
  collectCategoryItems,
  resolveProfileCredentialsPath
} from "./profile.ts";
import {
  ALL_DATA_CATEGORIES,
  DEFAULT_BACKUP_CATEGORIES,
  type BackupArchivePayload,
  type BackupCreateOptions,
  type BackupCreateResult,
  type BackupEntryMeta,
  type BackupListItem,
  type BackupManifest,
  type CleanResult,
  type DataCategoryId,
  type EncryptedCredentialsEnvelope,
  type MaintenanceProductProfile,
  type RestoreConflictItem,
  type RestoreConflictStrategy,
  type RestoreOptions,
  type RestorePreview,
  type RestoreResult,
  type StorageCategorySummary,
  type StorageInventory
} from "./types.ts";

const CATEGORY_SET = new Set<string>(ALL_DATA_CATEGORIES);
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function isDataCategoryId(v: unknown): v is DataCategoryId {
  return typeof v === "string" && CATEGORY_SET.has(v);
}

function normalizeCategories(
  input: readonly DataCategoryId[] | undefined,
  fallback: readonly DataCategoryId[]
): DataCategoryId[] {
  const source = input && input.length > 0 ? input : fallback;
  const out: DataCategoryId[] = [];
  const seen = new Set<DataCategoryId>();
  for (const c of source) {
    if (isDataCategoryId(c) && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

function parseMajorVersion(version: string): number | undefined {
  const m = /^v?(\d+)/.exec(version.trim());
  return m ? Number(m[1]) : undefined;
}

function computeEntriesDigest(entries: readonly BackupEntryMeta[]): string {
  const canonical = entries
    .map((e) => `${e.category}|${e.scope}|${e.relPath}|${e.sizeBytes}|${e.sha256}`)
    .sort()
    .join("\n");
  return sha256Hex(canonical);
}

function parseEncryptedEnvelope(raw: unknown): EncryptedCredentialsEnvelope | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Error("加密凭据信封格式非法");
  if (
    raw["algorithm"] !== "aes-256-gcm" ||
    raw["kdf"] !== "scrypt" ||
    typeof raw["saltHex"] !== "string" ||
    typeof raw["ivHex"] !== "string" ||
    typeof raw["authTagHex"] !== "string" ||
    typeof raw["ciphertextBase64"] !== "string" ||
    typeof raw["sha256"] !== "string"
  ) {
    throw new Error("加密凭据信封字段缺失或算法不受支持");
  }
  return {
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    saltHex: raw["saltHex"],
    ivHex: raw["ivHex"],
    authTagHex: raw["authTagHex"],
    ciphertextBase64: raw["ciphertextBase64"],
    sha256: raw["sha256"]
  };
}

function decodeArchiveBuffer(buf: Buffer): BackupArchivePayload {
  let rawJson: string;
  try {
    const isGzip = buf.length >= 2 && buf[0] === GZIP_MAGIC_0 && buf[1] === GZIP_MAGIC_1;
    rawJson = (isGzip ? gunzipSync(buf) : buf).toString("utf8");
  } catch (err: unknown) {
    throw new Error(`备份文件解压失败或已损坏: ${err instanceof Error ? err.message : String(err)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("备份文件 JSON 损坏，无法解析");
  }

  if (!isRecord(parsed) || !isRecord(parsed["manifest"]) || !isRecord(parsed["files"])) {
    throw new Error("备份文件结构非法：缺少 manifest 或 files");
  }

  const m = parsed["manifest"];
  if (m["formatVersion"] !== 1) {
    throw new Error(`不支持的备份格式版本: ${String(m["formatVersion"])}`);
  }
  if (
    typeof m["backupId"] !== "string" ||
    typeof m["productId"] !== "string" ||
    typeof m["productName"] !== "string" ||
    typeof m["productVersion"] !== "string" ||
    typeof m["frameworkVersion"] !== "string" ||
    typeof m["workspaceStateDir"] !== "string" ||
    typeof m["createdAt"] !== "string" ||
    typeof m["contentSha256"] !== "string" ||
    !Array.isArray(m["categories"]) ||
    !Array.isArray(m["entries"])
  ) {
    throw new Error("备份清单缺少必要元数据字段");
  }

  const categories = m["categories"].filter(isDataCategoryId);
  const filesObj = parsed["files"] as Record<string, unknown>;
  const files: Record<string, string> = {};
  const entries: BackupEntryMeta[] = [];

  for (const rawEntry of m["entries"]) {
    if (!isRecord(rawEntry)) throw new Error("备份条目格式非法");
    const category = rawEntry["category"];
    const scope = rawEntry["scope"];
    const relPathRaw = rawEntry["relPath"];
    const sizeBytes = rawEntry["sizeBytes"];
    const sha256 = rawEntry["sha256"];
    if (
      !isDataCategoryId(category) ||
      (scope !== "home" && scope !== "workspace") ||
      typeof relPathRaw !== "string" ||
      typeof sizeBytes !== "number" ||
      typeof sha256 !== "string"
    ) {
      throw new Error("备份条目字段非法");
    }
    const safeRel = assertSafeArchiveRelPath(relPathRaw);
    if (safeRel.toLowerCase() === "credentials.json" || safeRel.toLowerCase().endsWith("/credentials.json")) {
      throw new Error("安全拒绝：普通备份条目禁止包含明文 credentials.json");
    }
    const key = `${scope}:${safeRel}`;
    const b64 = filesObj[key];
    if (typeof b64 !== "string") {
      throw new Error(`备份文件缺失条目数据: '${key}'`);
    }
    const decoded = Buffer.from(b64, "base64");
    if (decoded.length !== sizeBytes || sha256Hex(decoded) !== sha256) {
      throw new Error(`备份条目完整性校验失败（文件可能已被篡改或损坏）: '${key}'`);
    }
    files[key] = b64;
    entries.push({ category, scope, relPath: safeRel, sizeBytes, sha256 });
  }

  if (computeEntriesDigest(entries) !== m["contentSha256"]) {
    throw new Error("备份清单总校验和 (contentSha256) 不匹配，备份已损坏");
  }

  const encryptedCredentials = parseEncryptedEnvelope(parsed["encryptedCredentials"]);
  const hasEncryptedCredentials = m["hasEncryptedCredentials"] === true;
  if (hasEncryptedCredentials && !encryptedCredentials) {
    throw new Error("备份清单声明包含加密凭据但缺少凭据密文信封");
  }

  const manifest: BackupManifest = {
    formatVersion: 1,
    backupId: m["backupId"],
    productId: m["productId"],
    productName: m["productName"],
    productVersion: m["productVersion"],
    frameworkVersion: m["frameworkVersion"],
    workspaceStateDir: m["workspaceStateDir"],
    createdAt: m["createdAt"],
    categories,
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.sizeBytes, 0),
    hasEncryptedCredentials,
    entries,
    contentSha256: m["contentSha256"]
  };

  return {
    manifest,
    files,
    ...(encryptedCredentials !== undefined ? { encryptedCredentials } : {})
  };
}

/** 扫描并汇总应用自有数据的存储分类与空间占用 */
export async function inspectStorageInventory(
  profile: MaintenanceProductProfile
): Promise<StorageInventory> {
  const categories: StorageCategorySummary[] = [];
  let totalFiles = 0;
  let totalBytes = 0;

  for (const id of ALL_DATA_CATEGORIES) {
    const items = await collectCategoryItems(profile, id);
    const bytes = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    totalFiles += items.length;
    totalBytes += bytes;
    const meta = CATEGORY_METADATA[id];
    categories.push({
      id,
      label: meta.label,
      description: meta.description,
      defaultInBackup: meta.defaultInBackup,
      cleanable: meta.cleanable,
      fileCount: items.length,
      totalBytes: bytes,
      samplePaths: items.slice(0, 5).map((item) => `${item.scope === "home" ? "~/" : ""}${item.relPath}`)
    });
  }

  const credPath = resolveProfileCredentialsPath(profile);
  let hasCredentials = false;
  let credentialsBytes = 0;
  if (existsSync(credPath)) {
    try {
      const lst = await lstat(credPath);
      if (lst.isFile() && !lst.isSymbolicLink()) {
        hasCredentials = true;
        credentialsBytes = lst.size;
      }
    } catch {
      // 忽略权限异常
    }
  }

  return {
    productId: profile.productId,
    productName: profile.productName,
    productVersion: profile.productVersion,
    workspaceDir: profile.workspaceDir,
    homeDir: profile.homeDir,
    workspaceStateDir: profile.workspaceStateDir,
    generatedAt: new Date().toISOString(),
    totalFiles,
    totalBytes,
    hasCredentials,
    credentialsBytes,
    categories
  };
}

/** 创建带完整校验和与产品标识的备份包（默认不包含敏感凭据，可选加密封装） */
export async function createBackup(
  profile: MaintenanceProductProfile,
  options: BackupCreateOptions = {}
): Promise<BackupCreateResult> {
  const categories = normalizeCategories(options.categories, DEFAULT_BACKUP_CATEGORIES);
  if (categories.length === 0 && !options.includeEncryptedCredentials) {
    throw new Error("至少需要选择一个数据分类进行备份");
  }

  return withMaintenanceLock(profile.lockFilePath, async () => {
    const entries: BackupEntryMeta[] = [];
    const files: Record<string, string> = {};

    for (const category of categories) {
      const items = await collectCategoryItems(profile, category);
      for (const item of items) {
        const safeRel = assertSafeArchiveRelPath(item.relPath);
        const buf = await readFile(item.absPath);
        const hash = sha256Hex(buf);
        const key = `${item.scope}:${safeRel}`;
        files[key] = buf.toString("base64");
        entries.push({
          category,
          scope: item.scope,
          relPath: safeRel,
          sizeBytes: buf.length,
          sha256: hash
        });
      }
    }

    let encryptedCredentials: EncryptedCredentialsEnvelope | undefined;
    if (options.includeEncryptedCredentials) {
      const passphrase = options.passphrase ?? "";
      if (passphrase.trim().length < 8) {
        throw new Error("开启加密凭据备份时必须提供至少 8 位口令");
      }
      const credPath = resolveProfileCredentialsPath(profile);
      if (existsSync(credPath)) {
        const credBuf = await readFile(credPath);
        encryptedCredentials = encryptCredentialsPayload(credBuf, passphrase);
      }
    }

    const backupId = randomUUID().slice(0, 12);
    const createdAt = new Date().toISOString();
    const manifest: BackupManifest = {
      formatVersion: 1,
      backupId,
      productId: profile.productId,
      productName: profile.productName,
      productVersion: profile.productVersion,
      frameworkVersion: profile.frameworkVersion,
      workspaceStateDir: profile.workspaceStateDir,
      createdAt,
      categories,
      fileCount: entries.length,
      totalBytes: entries.reduce((sum, e) => sum + e.sizeBytes, 0),
      hasEncryptedCredentials: encryptedCredentials !== undefined,
      entries,
      contentSha256: computeEntriesDigest(entries)
    };

    const payload: BackupArchivePayload = {
      manifest,
      files,
      ...(encryptedCredentials !== undefined ? { encryptedCredentials } : {})
    };
    const jsonBuf = Buffer.from(JSON.stringify(payload), "utf8");
    const compress = options.compress !== false;
    const finalBuf = compress ? gzipSync(jsonBuf) : jsonBuf;

    const stamp = createdAt.replace(/[:.]/g, "-").slice(0, 19);
    const defaultFileName = `${profile.productId}-${stamp}-${backupId}.lincode-backup.${compress ? "json.gz" : "json"}`;
    const backupPath = options.outputPath
      ? resolve(options.outputPath)
      : join(profile.backupsDir, defaultFileName);

    await atomicWriteBuffer(backupPath, finalBuf);
    return {
      ok: true,
      backupPath,
      archiveBytes: finalBuf.length,
      manifest
    };
  });
}

/** 列出当前产品备份目录中的所有备份包 */
export async function listBackups(profile: MaintenanceProductProfile): Promise<BackupListItem[]> {
  if (!existsSync(profile.backupsDir)) return [];
  const entries = await readdir(profile.backupsDir, { withFileTypes: true });
  const items: BackupListItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.includes(".lincode-backup.") && !entry.name.endsWith(".json") && !entry.name.endsWith(".gz")) {
      continue;
    }
    const abs = join(profile.backupsDir, entry.name);
    let size = 0;
    try {
      size = (await stat(abs)).size;
    } catch {
      continue;
    }
    try {
      const decoded = decodeArchiveBuffer(await readFile(abs));
      items.push({
        backupPath: abs,
        fileName: entry.name,
        archiveBytes: size,
        valid: true,
        manifest: decoded.manifest
      });
    } catch (err: unknown) {
      items.push({
        backupPath: abs,
        fileName: entry.name,
        archiveBytes: size,
        valid: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return items.sort((a, b) => {
    const ta = a.manifest?.createdAt ?? "";
    const tb = b.manifest?.createdAt ?? "";
    return tb.localeCompare(ta) || b.fileName.localeCompare(a.fileName);
  });
}

/** 校验备份包完整性并生成恢复前兼容性与冲突预览（不修改任何文件） */
export async function previewRestore(
  profile: MaintenanceProductProfile,
  backupPath: string,
  options: Pick<RestoreOptions, "categories"> = {}
): Promise<RestorePreview> {
  const errors: string[] = [];
  const warnings: string[] = [];

  let payload: BackupArchivePayload;
  try {
    const buf = await readFile(resolve(backupPath));
    payload = decodeArchiveBuffer(buf);
  } catch (err: unknown) {
    return {
      valid: false,
      compatible: false,
      errors: [err instanceof Error ? err.message : String(err)],
      warnings,
      selectedCategories: [],
      totalFilesToProcess: 0,
      conflicts: [],
      hasEncryptedCredentials: false
    };
  }

  const { manifest } = payload;
  if (manifest.productId !== profile.productId) {
    errors.push(
      `产品标识不匹配：该备份属于 '${manifest.productName} (${manifest.productId})'，禁止恢复到 '${profile.productName} (${profile.productId})'`
    );
  }
  if (manifest.workspaceStateDir !== profile.workspaceStateDir) {
    errors.push(
      `状态目录边界不匹配：备份为 '${manifest.workspaceStateDir}'，当前产品为 '${profile.workspaceStateDir}'`
    );
  }

  const backupMajor = parseMajorVersion(manifest.productVersion);
  const currentMajor = parseMajorVersion(profile.productVersion);
  if (backupMajor !== undefined && currentMajor !== undefined && backupMajor !== currentMajor) {
    warnings.push(
      `主版本差异提示：备份版本为 v${manifest.productVersion}，当前安装版本为 v${profile.productVersion}`
    );
  } else if (manifest.productVersion !== profile.productVersion) {
    warnings.push(
      `版本提示：备份来自 v${manifest.productVersion}，将恢复至当前 v${profile.productVersion}`
    );
  }

  const selectedCategories = normalizeCategories(options.categories, manifest.categories);
  const selectedSet = new Set<DataCategoryId>(selectedCategories);
  const targetEntries = manifest.entries.filter((e) => selectedSet.has(e.category));
  const conflicts: RestoreConflictItem[] = [];

  for (const entry of targetEntries) {
    const baseRoot = entry.scope === "home" ? profile.homeDir : profile.workspaceDir;
    let targetPath: string;
    try {
      targetPath = await assertContainedTargetPath(baseRoot, entry.relPath);
    } catch (err: unknown) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }
    const existsOnDisk = existsSync(targetPath);
    if (existsOnDisk) {
      conflicts.push({
        category: entry.category,
        scope: entry.scope,
        relPath: entry.relPath,
        targetPath,
        existsOnDisk: true
      });
    }
  }

  return {
    valid: true,
    compatible: errors.length === 0,
    errors,
    warnings,
    manifest,
    selectedCategories,
    totalFilesToProcess: targetEntries.length,
    conflicts,
    hasEncryptedCredentials: manifest.hasEncryptedCredentials
  };
}

/** 执行原子备份恢复（支持选择性分类、冲突策略、可选加密凭据解密，失败自动完整回滚） */
export async function restoreBackup(
  profile: MaintenanceProductProfile,
  backupPath: string,
  options: RestoreOptions = {}
): Promise<RestoreResult> {
  return withMaintenanceLock(profile.lockFilePath, async () => {
    const preview = await previewRestore(profile, backupPath, { categories: options.categories });
    if (!preview.valid || !preview.compatible || !preview.manifest) {
      return {
        ok: false,
        rolledBack: false,
        error: preview.errors.join("；") || "备份校验未通过",
        restoredFiles: [],
        skippedFiles: [],
        renamedFiles: [],
        credentialsRestored: false,
        warnings: preview.warnings
      };
    }

    const payload = decodeArchiveBuffer(await readFile(resolve(backupPath)));
    const strategy: RestoreConflictStrategy = options.conflictStrategy ?? "overwrite";
    const selectedSet = new Set<DataCategoryId>(preview.selectedCategories);
    const targetEntries = payload.manifest.entries.filter((e) => selectedSet.has(e.category));

    // 若用户要求恢复加密凭据，先完成口令解密校验，避免在写盘中途因口令错误失败
    let decryptedCreds: Buffer | undefined;
    if (options.restoreCredentials) {
      if (!payload.encryptedCredentials) {
        return {
          ok: false,
          rolledBack: false,
          error: "该备份包不包含加密凭据",
          restoredFiles: [],
          skippedFiles: [],
          renamedFiles: [],
          credentialsRestored: false,
          warnings: preview.warnings
        };
      }
      try {
        decryptedCreds = decryptCredentialsPayload(
          payload.encryptedCredentials,
          options.passphrase ?? ""
        );
      } catch (err: unknown) {
        return {
          ok: false,
          rolledBack: false,
          error: err instanceof Error ? err.message : String(err),
          restoredFiles: [],
          skippedFiles: [],
          renamedFiles: [],
          credentialsRestored: false,
          warnings: preview.warnings
        };
      }
    }

    const tx = new SnapshotTransaction();
    const restoredFiles: string[] = [];
    const skippedFiles: string[] = [];
    const renamedFiles: { original: string; renamedTo: string }[] = [];

    try {
      for (let i = 0; i < targetEntries.length; i += 1) {
        const entry = targetEntries[i]!;
        const baseRoot = entry.scope === "home" ? profile.homeDir : profile.workspaceDir;
        let destPath = await assertContainedTargetPath(baseRoot, entry.relPath);
        const alreadyExists = existsSync(destPath);

        if (alreadyExists && strategy === "skip") {
          skippedFiles.push(destPath);
          continue;
        }
        let renamedFrom: string | undefined;
        if (alreadyExists && strategy === "rename") {
          renamedFrom = destPath;
          destPath = resolveConflictRenamePath(destPath);
        }

        if (options.onBeforeWriteEntry) {
          await options.onBeforeWriteEntry(i, destPath);
        }

        const key = `${entry.scope}:${entry.relPath}`;
        const rawBytes = Buffer.from(payload.files[key]!, "base64");
        await tx.write(destPath, rawBytes);

        if (renamedFrom) {
          renamedFiles.push({ original: renamedFrom, renamedTo: destPath });
        } else {
          restoredFiles.push(destPath);
        }
      }

      let credentialsRestored = false;
      if (decryptedCreds) {
        const credPath = resolveProfileCredentialsPath(profile);
        await tx.write(credPath, decryptedCreds);
        credentialsRestored = true;
      }

      return {
        ok: true,
        rolledBack: false,
        restoredFiles,
        skippedFiles,
        renamedFiles,
        credentialsRestored,
        warnings: preview.warnings
      };
    } catch (err: unknown) {
      await tx.rollback();
      return {
        ok: false,
        rolledBack: true,
        error: err instanceof Error ? err.message : String(err),
        restoredFiles: [],
        skippedFiles: [],
        renamedFiles: [],
        credentialsRestored: false,
        warnings: preview.warnings
      };
    }
  });
}

/** 安全清理选定的应用自有数据分类（严禁删除工作区工程文件或应用安装目录） */
export async function cleanCategories(
  profile: MaintenanceProductProfile,
  categories: readonly DataCategoryId[]
): Promise<CleanResult> {
  const chosen = normalizeCategories(categories, []);
  if (chosen.length === 0) {
    throw new Error("请至少选择一个要清理的数据分类");
  }
  return withMaintenanceLock(profile.lockFilePath, async () => {
    const tx = new SnapshotTransaction();
    let deletedFiles = 0;
    let freedBytes = 0;
    try {
      for (const cat of chosen) {
        const items = await collectCategoryItems(profile, cat);
        for (const item of items) {
          const baseRoot = item.scope === "home" ? profile.homeDir : profile.workspaceDir;
          const safeTarget = await assertContainedTargetPath(baseRoot, item.relPath);
          await tx.remove(safeTarget);
          deletedFiles += 1;
          freedBytes += item.sizeBytes;
        }
      }
      return { ok: true, categories: chosen, deletedFiles, freedBytes };
    } catch (err: unknown) {
      await tx.rollback();
      throw err;
    }
  });
}

export function formatBackupDisplayName(backupPath: string): string {
  return basename(backupPath);
}
