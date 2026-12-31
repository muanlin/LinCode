/**
 * LinCode - 系统维护、原厂插件保障、备份与恢复核心契约类型
 *
 * 所有数据结构严格区分应用安装文件、应用自有用户/工作区数据与用户工程文件，
 * 并通过 productId 与 workspaceStateDir 实现 LinCode 与下游产品（如 LinEDA）的完全隔离。
 */

import type { AppConfig } from "../config/app-config.ts";
import type { DoctorCheckItem } from "../diagnostics/doctor.ts";

export type DataCategoryId = "config" | "plugins" | "sessions" | "artifacts" | "cache";

export const ALL_DATA_CATEGORIES: readonly DataCategoryId[] = [
  "config",
  "plugins",
  "sessions",
  "artifacts",
  "cache"
];

export const DEFAULT_BACKUP_CATEGORIES: readonly DataCategoryId[] = [
  "config",
  "plugins",
  "sessions",
  "artifacts"
];

export interface MaintenanceProductProfile {
  /** 稳定产品标识（如 "lincode"、"lineda"），跨产品备份/恢复严格隔离 */
  readonly productId: string;
  readonly productName: string;
  readonly productVersion: string;
  readonly frameworkVersion: string;
  /** 工作区内应用自有状态目录名（如 ".lincode" 或 ".lineda"） */
  readonly workspaceStateDir: string;
  /** 用户主目录下应用自有数据目录（如 ~/.lincode 或 ~/.lineda） */
  readonly homeDir: string;
  /** 当前工作区根目录 */
  readonly workspaceDir: string;
  /** 应用安装根目录（只读完整性校验，绝不被清理或重置删除） */
  readonly applicationRootDir: string;
  /** 当前产品当前安装版本的原厂插件 ID 基线 */
  readonly factoryPluginIds: readonly string[];
  /** 当前产品当前安装版本的原厂默认配置（绝不把框架新增可选插件强加给下游产品） */
  readonly factoryConfig?: AppConfig | undefined;
  /** 工作区内明确归属应用产物的相对目录（默认仅 ["output/sessions"]，严禁扫描工程源码） */
  readonly managedArtifactDirs: readonly string[];
  /** 会话持久化目录（默认 <workspace>/<stateDir>/sessions，桌面端可为 <homeDir>/sessions） */
  readonly sessionsDir: string;
  /** 备份包存放目录（默认 <homeDir>/backups） */
  readonly backupsDir: string;
  /** 锁文件路径（默认 <homeDir>/.maintenance.lock） */
  readonly lockFilePath: string;
}

export interface StorageCategoryItem {
  readonly scope: "home" | "workspace";
  readonly relPath: string;
  readonly absPath: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface StorageCategorySummary {
  readonly id: DataCategoryId;
  readonly label: string;
  readonly description: string;
  readonly defaultInBackup: boolean;
  readonly cleanable: boolean;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly samplePaths: readonly string[];
}

export interface StorageInventory {
  readonly productId: string;
  readonly productName: string;
  readonly productVersion: string;
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly workspaceStateDir: string;
  readonly generatedAt: string;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly hasCredentials: boolean;
  readonly credentialsBytes: number;
  readonly categories: readonly StorageCategorySummary[];
}

export interface FactoryPluginStatus {
  readonly pluginId: string;
  readonly isFactory: boolean;
  readonly disabledInState: boolean;
  readonly shadowedByLocalFile?: string | undefined;
  readonly overriddenInWorkspaceConfig: boolean;
  readonly status: "factory" | "disabled" | "shadowed" | "config-overridden";
}

export interface FactoryRestoreResult {
  readonly ok: boolean;
  readonly restoredPlugins: readonly string[];
  readonly quarantinedFiles: readonly { readonly from: string; readonly to: string }[];
  readonly preservedThirdPartyPlugins: readonly string[];
  readonly configUpdated: boolean;
  readonly stateUpdated: boolean;
  readonly notes: readonly string[];
}

export interface RepairPlanItem {
  readonly id: string;
  readonly domain: "runtime" | "install" | "config" | "plugins" | "sessions";
  readonly severity: "info" | "warn" | "error";
  readonly title: string;
  readonly detail: string;
  readonly targetPath?: string | undefined;
  readonly autoFixable: boolean;
  readonly actionKind:
    | "none"
    | "quarantine-corrupt-config"
    | "quarantine-corrupt-json"
    | "quarantine-broken-plugin"
    | "reenable-factory-plugin"
    | "repair-session-tail"
    | "quarantine-corrupt-session";
}

export interface RepairDiagnosis {
  readonly productId: string;
  readonly productName: string;
  readonly productVersion: string;
  readonly nodeVersion: string;
  readonly workspaceDir: string;
  readonly homeDir: string;
  readonly generatedAt: string;
  readonly healthy: boolean;
  readonly canBootNormally: boolean;
  readonly checks: readonly DoctorCheckItem[];
  readonly plan: readonly RepairPlanItem[];
}

export interface RepairActionOutcome {
  readonly actionId: string;
  readonly title: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly quarantinedTo?: string | undefined;
}

export interface RepairExecutionResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly backupPath?: string | undefined;
  readonly before: RepairDiagnosis;
  readonly actions: readonly RepairActionOutcome[];
  readonly after: RepairDiagnosis;
}

export interface BackupEntryMeta {
  readonly category: DataCategoryId;
  readonly scope: "home" | "workspace";
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface EncryptedCredentialsEnvelope {
  readonly algorithm: "aes-256-gcm";
  readonly kdf: "scrypt";
  readonly saltHex: string;
  readonly ivHex: string;
  readonly authTagHex: string;
  readonly ciphertextBase64: string;
  readonly sha256: string;
}

export interface BackupManifest {
  readonly formatVersion: 1;
  readonly backupId: string;
  readonly productId: string;
  readonly productName: string;
  readonly productVersion: string;
  readonly frameworkVersion: string;
  readonly workspaceStateDir: string;
  readonly createdAt: string;
  readonly categories: readonly DataCategoryId[];
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly hasEncryptedCredentials: boolean;
  readonly entries: readonly BackupEntryMeta[];
  readonly contentSha256: string;
}

export interface BackupArchivePayload {
  readonly manifest: BackupManifest;
  /** key = `${scope}:${relPath}`, value = base64 bytes */
  readonly files: Readonly<Record<string, string>>;
  readonly encryptedCredentials?: EncryptedCredentialsEnvelope | undefined;
}

export interface BackupCreateOptions {
  readonly categories?: readonly DataCategoryId[] | undefined;
  readonly outputPath?: string | undefined;
  readonly includeEncryptedCredentials?: boolean | undefined;
  readonly passphrase?: string | undefined;
  readonly compress?: boolean | undefined;
}

export interface BackupCreateResult {
  readonly ok: boolean;
  readonly backupPath: string;
  readonly archiveBytes: number;
  readonly manifest: BackupManifest;
}

export interface BackupListItem {
  readonly backupPath: string;
  readonly fileName: string;
  readonly archiveBytes: number;
  readonly valid: boolean;
  readonly error?: string | undefined;
  readonly manifest?: BackupManifest | undefined;
}

export type RestoreConflictStrategy = "overwrite" | "skip" | "rename";

export interface RestoreConflictItem {
  readonly category: DataCategoryId;
  readonly scope: "home" | "workspace";
  readonly relPath: string;
  readonly targetPath: string;
  readonly existsOnDisk: boolean;
}

export interface RestorePreview {
  readonly valid: boolean;
  readonly compatible: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly manifest?: BackupManifest | undefined;
  readonly selectedCategories: readonly DataCategoryId[];
  readonly totalFilesToProcess: number;
  readonly conflicts: readonly RestoreConflictItem[];
  readonly hasEncryptedCredentials: boolean;
}

export interface RestoreOptions {
  readonly categories?: readonly DataCategoryId[] | undefined;
  readonly conflictStrategy?: RestoreConflictStrategy | undefined;
  readonly restoreCredentials?: boolean | undefined;
  readonly passphrase?: string | undefined;
  /** 内部测试注入钩子：在写入第 N 个文件时模拟中断以验证原子回滚 */
  readonly onBeforeWriteEntry?: ((index: number, targetPath: string) => void | Promise<void>) | undefined;
}

export interface RestoreResult {
  readonly ok: boolean;
  readonly rolledBack: boolean;
  readonly error?: string | undefined;
  readonly restoredFiles: readonly string[];
  readonly skippedFiles: readonly string[];
  readonly renamedFiles: readonly { readonly original: string; readonly renamedTo: string }[];
  readonly credentialsRestored: boolean;
  readonly warnings: readonly string[];
}

export interface CleanResult {
  readonly ok: boolean;
  readonly categories: readonly DataCategoryId[];
  readonly deletedFiles: number;
  readonly freedBytes: number;
}

export type FactoryResetLevel = "factory-plugins" | "default-settings" | "full-reset";

export interface FactoryResetOptions {
  readonly level: FactoryResetLevel;
  readonly confirm?: boolean | undefined;
  readonly backupFirst?: boolean | undefined;
  readonly clearSessions?: boolean | undefined;
  readonly clearCredentials?: boolean | undefined;
  readonly clearArtifacts?: boolean | undefined;
}

export interface FactoryResetPreview {
  readonly level: FactoryResetLevel;
  readonly productId: string;
  readonly productName: string;
  readonly productVersion: string;
  readonly willDelete: readonly string[];
  readonly willRestore: readonly string[];
  readonly willKeep: readonly string[];
  readonly estimatedBytesToDelete: number;
  readonly requiresExplicitConfirm: boolean;
}

export interface FactoryResetResult {
  readonly ok: boolean;
  readonly level: FactoryResetLevel;
  readonly rolledBack: boolean;
  readonly backupPath?: string | undefined;
  readonly deletedPaths: readonly string[];
  readonly restoredItems: readonly string[];
  readonly keptItems: readonly string[];
  readonly error?: string | undefined;
}
