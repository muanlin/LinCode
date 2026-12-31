/**
 * LinCode - 系统维护、原厂插件恢复、备份恢复与三级出厂重置统一出口
 */

export * from "./types.ts";
export {
  createMaintenanceProductProfile,
  LINCODE_FACTORY_PLUGIN_IDS,
  CATEGORY_METADATA,
  collectCategoryItems,
  resolveProfileCredentialsPath,
  type CreateProductProfileOptions
} from "./profile.ts";
export {
  assertSafeArchiveRelPath,
  assertContainedTargetPath,
  atomicWriteBuffer,
  withMaintenanceLock,
  resolveConflictRenamePath,
  SnapshotTransaction,
  sha256Hex,
  encryptCredentialsPayload,
  decryptCredentialsPayload
} from "./fs-safe.ts";
export {
  isDataCategoryId,
  inspectStorageInventory,
  createBackup,
  listBackups,
  previewRestore,
  restoreBackup,
  cleanCategories
} from "./backup.ts";
export {
  inspectFactoryPlugins,
  restoreFactoryPlugins,
  diagnoseSystem,
  repairSystem,
  formatRepairDiagnosisLines
} from "./repair.ts";
export {
  previewFactoryReset,
  executeFactoryReset
} from "./factory-reset.ts";
export {
  MAINTENANCE_CLI_SUBCOMMANDS,
  MAINTENANCE_CLI_USAGE,
  isMaintenanceCliCommand,
  runMaintenanceCli,
  type MaintenanceCliOutput
} from "./cli.ts";
