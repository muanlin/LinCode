/**
 * LinCode - 三级恢复出厂设置引擎
 *
 * 1. factory-plugins（恢复原厂插件）：仅撤销原厂插件的禁用/覆盖/本地替代；
 * 2. default-settings（恢复默认设置）：重置应用配置与客户端偏好，保留用户会话、凭据与第三方插件；
 * 3. full-reset（完整恢复出厂设置）：清除自定义配置、用户插件及用户明确勾选的数据项，恢复当前版本初始可启动状态。
 *
 * 严格隔离：仅操作当前产品自有数据目录，绝不触碰应用安装目录或工作区工程文件。
 */

import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { createBackup } from "./backup.ts";
import {
  assertContainedTargetPath,
  SnapshotTransaction,
  withMaintenanceLock
} from "./fs-safe.ts";
import { collectCategoryItems, resolveProfileCredentialsPath } from "./profile.ts";
import { inspectFactoryPlugins, restoreFactoryPlugins } from "./repair.ts";
import type {
  FactoryResetOptions,
  FactoryResetPreview,
  FactoryResetResult,
  MaintenanceProductProfile
} from "./types.ts";

/** 生成恢复出厂设置前的精确影响预览（将删除、将恢复、将保留） */
export async function previewFactoryReset(
  profile: MaintenanceProductProfile,
  options: FactoryResetOptions
): Promise<FactoryResetPreview> {
  const willDelete: string[] = [];
  const willRestore: string[] = [];
  const willKeep: string[] = [
    `工作区工程源码与非应用文件 (${profile.workspaceDir})`,
    `应用安装文件 (${profile.applicationRootDir})`
  ];
  let estimatedBytesToDelete = 0;

  if (options.level === "factory-plugins") {
    const statuses = await inspectFactoryPlugins(profile);
    const modified = statuses.filter((s) => s.status !== "factory");
    if (modified.length > 0) {
      willRestore.push(...modified.map((m) => `原厂插件 '${m.pluginId}' (${m.status})`));
    } else {
      willRestore.push("全部原厂插件均已处于原厂基线状态");
    }
    willKeep.push("用户第三方插件、模型配置、客户端偏好、历史会话、凭据与产物");
    return {
      level: options.level,
      productId: profile.productId,
      productName: profile.productName,
      productVersion: profile.productVersion,
      willDelete,
      willRestore,
      willKeep,
      estimatedBytesToDelete,
      requiresExplicitConfirm: false
    };
  }

  if (options.level === "default-settings") {
    const configItems = await collectCategoryItems(profile, "config");
    for (const item of configItems) {
      willDelete.push(`${item.scope === "home" ? "~/" : ""}${item.relPath}`);
      estimatedBytesToDelete += item.sizeBytes;
    }
    const stateFile = join(profile.workspaceDir, profile.workspaceStateDir, "plugins-state.json");
    if (existsSync(stateFile)) {
      willRestore.push(`${profile.workspaceStateDir}/plugins-state.json（重置为默认启用状态）`);
    }
    willRestore.push(`恢复 ${profile.productName} v${profile.productVersion} 默认设置与客户端偏好`);
    willKeep.push("历史会话、API 凭据、用户第三方插件与应用产物");
    return {
      level: options.level,
      productId: profile.productId,
      productName: profile.productName,
      productVersion: profile.productVersion,
      willDelete,
      willRestore,
      willKeep,
      estimatedBytesToDelete,
      requiresExplicitConfirm: true
    };
  }

  // full-reset
  for (const cat of ["config", "plugins", "cache"] as const) {
    const items = await collectCategoryItems(profile, cat);
    for (const item of items) {
      willDelete.push(`${item.scope === "home" ? "~/" : ""}${item.relPath}`);
      estimatedBytesToDelete += item.sizeBytes;
    }
  }
  if (options.clearSessions) {
    const items = await collectCategoryItems(profile, "sessions");
    for (const item of items) {
      willDelete.push(`${item.scope === "home" ? "~/" : ""}${item.relPath}`);
      estimatedBytesToDelete += item.sizeBytes;
    }
  } else {
    willKeep.push("历史会话与持久化数据（未勾选清除）");
  }
  if (options.clearArtifacts) {
    const items = await collectCategoryItems(profile, "artifacts");
    for (const item of items) {
      willDelete.push(`${item.scope === "home" ? "~/" : ""}${item.relPath}`);
      estimatedBytesToDelete += item.sizeBytes;
    }
  } else {
    willKeep.push("应用生成产物与附件（未勾选清除）");
  }
  const credPath = resolveProfileCredentialsPath(profile);
  if (options.clearCredentials) {
    if (existsSync(credPath)) {
      const sz = await lstat(credPath).then((s) => s.size).catch(() => 0);
      willDelete.push("~/credentials.json（用户凭据）");
      estimatedBytesToDelete += sz;
    }
  } else {
    willKeep.push("敏感 API 凭据（未勾选清除）");
  }
  willRestore.push(`恢复 ${profile.productName} v${profile.productVersion} 初始原厂可启动状态`);

  return {
    level: options.level,
    productId: profile.productId,
    productName: profile.productName,
    productVersion: profile.productVersion,
    willDelete,
    willRestore,
    willKeep,
    estimatedBytesToDelete,
    requiresExplicitConfirm: true
  };
}

/** 执行三级恢复出厂设置（支持操作前自动备份与失败原子回滚） */
export async function executeFactoryReset(
  profile: MaintenanceProductProfile,
  options: FactoryResetOptions
): Promise<FactoryResetResult> {
  const preview = await previewFactoryReset(profile, options);
  if (preview.requiresExplicitConfirm && options.confirm !== true) {
    return {
      ok: false,
      level: options.level,
      rolledBack: false,
      deletedPaths: [],
      restoredItems: [],
      keptItems: preview.willKeep,
      error: "高影响恢复出厂操作需要显式确认（confirm: true）"
    };
  }

  let backupPath: string | undefined;
  if (options.backupFirst) {
    const bk = await createBackup(profile);
    backupPath = bk.backupPath;
  }

  if (options.level === "factory-plugins") {
    const res = await restoreFactoryPlugins(profile, { all: true });
    return {
      ok: res.ok,
      level: options.level,
      rolledBack: false,
      ...(backupPath !== undefined ? { backupPath } : {}),
      deletedPaths: res.quarantinedFiles.map((q) => q.from),
      restoredItems:
        res.restoredPlugins.length > 0
          ? res.restoredPlugins.map((id) => `原厂插件 ${id}`)
          : ["全部原厂插件保持原厂基线"],
      keptItems: preview.willKeep
    };
  }

  return withMaintenanceLock(profile.lockFilePath, async () => {
    const tx = new SnapshotTransaction();
    const deletedPaths: string[] = [];
    const restoredItems: string[] = [];

    try {
      const removeCategory = async (cat: "config" | "plugins" | "sessions" | "artifacts" | "cache"): Promise<void> => {
        const items = await collectCategoryItems(profile, cat);
        for (const item of items) {
          const baseRoot = item.scope === "home" ? profile.homeDir : profile.workspaceDir;
          const safeTarget = await assertContainedTargetPath(baseRoot, item.relPath);
          await tx.remove(safeTarget);
          deletedPaths.push(safeTarget);
        }
      };

      if (options.level === "default-settings") {
        await removeCategory("config");
        const statePath = join(profile.workspaceDir, profile.workspaceStateDir, "plugins-state.json");
        if (existsSync(statePath)) {
          await tx.write(statePath, `${JSON.stringify({ version: 1, disabled: [] }, null, 2)}\n`);
        }
        restoredItems.push(`已恢复 ${profile.productName} v${profile.productVersion} 默认配置与客户端偏好`);
      } else {
        // full-reset
        await removeCategory("config");
        await removeCategory("plugins");
        await removeCategory("cache");
        if (options.clearSessions) await removeCategory("sessions");
        if (options.clearArtifacts) await removeCategory("artifacts");
        if (options.clearCredentials) {
          const credPath = resolveProfileCredentialsPath(profile);
          if (existsSync(credPath)) {
            await tx.remove(credPath);
            deletedPaths.push(credPath);
          }
        }
        // 写入干净的初始插件开关文件，保证应用立即可正常启动
        const statePath = join(profile.workspaceDir, profile.workspaceStateDir, "plugins-state.json");
        await tx.write(statePath, `${JSON.stringify({ version: 1, disabled: [] }, null, 2)}\n`);
        restoredItems.push(`已恢复 ${profile.productName} v${profile.productVersion} 完整出厂基线状态`);
      }

      return {
        ok: true,
        level: options.level,
        rolledBack: false,
        ...(backupPath !== undefined ? { backupPath } : {}),
        deletedPaths,
        restoredItems,
        keptItems: preview.willKeep
      };
    } catch (err: unknown) {
      await tx.rollback();
      return {
        ok: false,
        level: options.level,
        rolledBack: true,
        ...(backupPath !== undefined ? { backupPath } : {}),
        deletedPaths: [],
        restoredItems: [],
        keptItems: preview.willKeep,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  });
}
