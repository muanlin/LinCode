/**
 * LinCode - 独立系统维护与故障恢复 CLI 入口 (repair / backup / restore / reset)
 *
 * 在 bootstrap 加载工作区配置、信任确认及任何业务插件之前直接运行，
 * 保证即使配置损坏、用户插件报错或 UI 无法启动，用户仍能通过命令行诊断并恢复系统。
 */

import {
  cleanCategories,
  createBackup,
  inspectStorageInventory,
  isDataCategoryId,
  listBackups,
  previewRestore,
  restoreBackup
} from "./backup.ts";
import { executeFactoryReset, previewFactoryReset } from "./factory-reset.ts";
import {
  diagnoseSystem,
  formatRepairDiagnosisLines,
  inspectFactoryPlugins,
  repairSystem,
  restoreFactoryPlugins
} from "./repair.ts";
import {
  ALL_DATA_CATEGORIES,
  type DataCategoryId,
  type FactoryResetLevel,
  type MaintenanceProductProfile,
  type RestoreConflictStrategy
} from "./types.ts";

export const MAINTENANCE_CLI_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "repair",
  "backup",
  "restore",
  "reset"
]);

export function isMaintenanceCliCommand(argv: readonly string[]): boolean {
  const first = argv[0]?.trim().toLowerCase();
  return first !== undefined && MAINTENANCE_CLI_SUBCOMMANDS.has(first);
}

export interface MaintenanceCliOutput {
  log(line: string): void;
  error(line: string): void;
}

function parseCategoriesFlag(raw: string | undefined): DataCategoryId[] | undefined {
  if (!raw) return undefined;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const p of parts) {
    if (!isDataCategoryId(p)) {
      throw new Error(`未知数据分类 '${p}'，可选值：${ALL_DATA_CATEGORIES.join(", ")}`);
    }
  }
  return parts as DataCategoryId[];
}

function readFlag(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

function hasFlag(args: readonly string[], ...names: string[]): boolean {
  return args.some((a) => names.includes(a));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const MAINTENANCE_CLI_USAGE = [
  "独立系统维护与故障恢复命令（无需加载业务插件或大模型）:",
  "  lincode repair [--apply|--dry-run] [--backup-first] [--json]",
  "  lincode repair plugins [<pluginId>|--all] [--json]",
  "  lincode backup [--categories config,plugins,sessions,artifacts,cache] [--out <path>] [--encrypt-credentials --passphrase <pwd>] [--json]",
  "  lincode backup list [--json]",
  "  lincode backup inventory [--json]",
  "  lincode backup clean --categories <cache,artifacts,...> [--confirm] [--json]",
  "  lincode restore <backupFile> [--categories ...] [--conflict overwrite|skip|rename] [--apply] [--restore-credentials --passphrase <pwd>] [--json]",
  "  lincode reset <factory-plugins|default-settings|full-reset> [--confirm] [--backup-first] [--clear-sessions] [--clear-credentials] [--clear-artifacts] [--json]"
].join("\n");

export async function runMaintenanceCli(
  argv: readonly string[],
  profile: MaintenanceProductProfile,
  io: MaintenanceCliOutput = { log: (l) => console.log(l), error: (l) => console.error(l) }
): Promise<number> {
  const cmd = argv[0]?.trim().toLowerCase() ?? "";
  const rest = argv.slice(1);
  const asJson = hasFlag(rest, "--json");

  if (hasFlag(rest, "-h", "--help")) {
    io.log(MAINTENANCE_CLI_USAGE);
    return 0;
  }

  try {
    if (cmd === "repair") {
      const sub = rest[0]?.trim().toLowerCase();
      if (sub === "plugins") {
        const targetArg = rest[1] && !rest[1].startsWith("-") ? rest[1].trim() : undefined;
        const restoreAll = hasFlag(rest, "--all");
        if (!targetArg && !restoreAll) {
          const statuses = await inspectFactoryPlugins(profile);
          if (asJson) {
            io.log(JSON.stringify({ productId: profile.productId, plugins: statuses }, null, 2));
            return 0;
          }
          io.log(`${profile.productName} 原厂插件状态 (v${profile.productVersion}):`);
          const customized = statuses.filter((s) => s.status !== "factory");
          if (customized.length === 0) {
            io.log("  全部原厂插件均处于原厂基线状态。");
          } else {
            for (const s of customized) {
              io.log(`  - ${s.pluginId}: ${s.status}${s.shadowedByLocalFile ? ` (${s.shadowedByLocalFile})` : ""}`);
            }
            io.log("提示：使用 `lincode repair plugins <pluginId>` 或 `lincode repair plugins --all` 恢复。");
          }
          return 0;
        }
        const res = await restoreFactoryPlugins(profile, restoreAll ? { all: true } : { pluginId: targetArg });
        if (asJson) {
          io.log(JSON.stringify(res, null, 2));
          return res.ok ? 0 : 1;
        }
        io.log(
          res.restoredPlugins.length > 0
            ? `已恢复原厂插件：${res.restoredPlugins.join(", ")}`
            : "目标原厂插件已处于原厂状态，无需修改。"
        );
        for (const q of res.quarantinedFiles) {
          io.log(`  已隔离覆盖文件：${q.from} -> ${q.to}`);
        }
        for (const note of res.notes) io.log(`  提示：${note}`);
        return 0;
      }

      const apply = hasFlag(rest, "--apply") || sub === "fix";
      const dryRun = hasFlag(rest, "--dry-run") || !apply;
      const backupFirst = hasFlag(rest, "--backup-first");

      if (!apply) {
        const diag = await diagnoseSystem(profile);
        if (asJson) {
          io.log(JSON.stringify(diag, null, 2));
        } else {
          for (const line of formatRepairDiagnosisLines(diag)) io.log(line);
          if (diag.plan.some((p) => p.autoFixable)) {
            io.log("提示：运行 `lincode repair --apply --backup-first` 执行自动修复。");
          }
        }
        return diag.canBootNormally ? 0 : 1;
      }

      const result = await repairSystem(profile, { dryRun, createBackupFirst: backupFirst });
      if (asJson) {
        io.log(JSON.stringify(result, null, 2));
      } else {
        if (result.backupPath) io.log(`修复前已创建安全备份: ${result.backupPath}`);
        for (const act of result.actions) {
          io.log(`  [${act.ok ? "✓" : "✗"}] ${act.title}: ${act.detail}`);
        }
        io.log(result.after.canBootNormally ? "修复后校验：系统已恢复可正常启动状态。" : "修复后仍存在需人工处理的项。");
      }
      return result.ok ? 0 : 1;
    }

    if (cmd === "backup") {
      const sub = rest[0]?.trim().toLowerCase();
      if (sub === "list") {
        const list = await listBackups(profile);
        if (asJson) {
          io.log(JSON.stringify({ backupsDir: profile.backupsDir, backups: list }, null, 2));
          return 0;
        }
        if (list.length === 0) {
          io.log(`暂无备份文件 (${profile.backupsDir})`);
          return 0;
        }
        for (const b of list) {
          io.log(
            b.valid && b.manifest
              ? `  ${b.fileName} | ${b.manifest.productId} v${b.manifest.productVersion} | ${b.manifest.categories.join(",")} | ${formatBytes(b.archiveBytes)}`
              : `  ${b.fileName} | [已损坏] ${b.error ?? ""}`
          );
        }
        return 0;
      }
      if (sub === "inventory") {
        const inv = await inspectStorageInventory(profile);
        if (asJson) {
          io.log(JSON.stringify(inv, null, 2));
          return 0;
        }
        io.log(`${inv.productName} 数据占用 (${inv.totalFiles} 个文件，共 ${formatBytes(inv.totalBytes)}):`);
        for (const c of inv.categories) {
          io.log(`  - ${c.label} (${c.id}): ${c.fileCount} 文件, ${formatBytes(c.totalBytes)}`);
        }
        io.log(`  - 敏感凭据: ${inv.hasCredentials ? `存在 (${formatBytes(inv.credentialsBytes)}，默认不含在普通备份)` : "无"}`);
        return 0;
      }
      if (sub === "clean") {
        const categories = parseCategoriesFlag(readFlag(rest, "--categories"));
        if (!categories || categories.length === 0) {
          throw new Error("请通过 --categories 指定要清理的分类（例如 --categories cache,artifacts）");
        }
        if (!hasFlag(rest, "--confirm", "--yes")) {
          const inv = await inspectStorageInventory(profile);
          const chosen = inv.categories.filter((c) => categories.includes(c.id));
          if (asJson) {
            io.log(JSON.stringify({ dryRun: true, categories: chosen }, null, 2));
          } else {
            io.log("清理预览（添加 --confirm 执行）：");
            for (const c of chosen) io.log(`  将清理 ${c.label} (${c.id}): ${c.fileCount} 文件 / ${formatBytes(c.totalBytes)}`);
          }
          return 0;
        }
        const cleaned = await cleanCategories(profile, categories);
        io.log(asJson ? JSON.stringify(cleaned, null, 2) : `已清理 ${cleaned.deletedFiles} 个文件，释放 ${formatBytes(cleaned.freedBytes)}。`);
        return 0;
      }

      const categories = parseCategoriesFlag(readFlag(rest, "--categories"));
      const outputPath = readFlag(rest, "--out");
      const includeEncryptedCredentials = hasFlag(rest, "--encrypt-credentials");
      const passphrase = readFlag(rest, "--passphrase");
      const created = await createBackup(profile, {
        categories,
        outputPath,
        includeEncryptedCredentials,
        passphrase
      });
      if (asJson) {
        io.log(JSON.stringify(created, null, 2));
      } else {
        io.log(`备份已创建: ${created.backupPath}`);
        io.log(
          `  产品: ${created.manifest.productName} v${created.manifest.productVersion} · 分类: ${created.manifest.categories.join(", ")} · 文件: ${created.manifest.fileCount} · 大小: ${formatBytes(created.archiveBytes)}`
        );
      }
      return 0;
    }

    if (cmd === "restore") {
      const backupFile = rest.find((a) => !a.startsWith("-"));
      if (!backupFile) {
        throw new Error("用法：lincode restore <backupFile> [--categories ...] [--conflict overwrite|skip|rename] [--apply]");
      }
      const categories = parseCategoriesFlag(readFlag(rest, "--categories"));
      const conflictRaw = readFlag(rest, "--conflict");
      const conflictStrategy: RestoreConflictStrategy =
        conflictRaw === "skip" || conflictRaw === "rename" ? conflictRaw : "overwrite";
      const apply = hasFlag(rest, "--apply");

      if (!apply) {
        const preview = await previewRestore(profile, backupFile, { categories });
        if (asJson) {
          io.log(JSON.stringify(preview, null, 2));
        } else {
          io.log(`备份校验: ${preview.valid ? "通过" : "失败"} | 兼容性: ${preview.compatible ? "兼容" : "不兼容"}`);
          for (const err of preview.errors) io.error(`  [错误] ${err}`);
          for (const warn of preview.warnings) io.log(`  [提示] ${warn}`);
          if (preview.compatible) {
            io.log(`  待处理文件: ${preview.totalFilesToProcess}，存在冲突: ${preview.conflicts.length}`);
            io.log("  确认无误后请追加 --apply 执行恢复。");
          }
        }
        return preview.valid && preview.compatible ? 0 : 1;
      }

      const res = await restoreBackup(profile, backupFile, {
        categories,
        conflictStrategy,
        restoreCredentials: hasFlag(rest, "--restore-credentials"),
        passphrase: readFlag(rest, "--passphrase")
      });
      if (asJson) {
        io.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        io.log(
          `恢复完成：写入 ${res.restoredFiles.length} 个文件，跳过 ${res.skippedFiles.length} 个，重命名保留 ${res.renamedFiles.length} 个。`
        );
      } else {
        io.error(`恢复失败${res.rolledBack ? "（已自动回滚）" : ""}: ${res.error ?? "未知错误"}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === "reset") {
      const levelRaw = rest[0]?.trim().toLowerCase();
      if (
        levelRaw !== "factory-plugins" &&
        levelRaw !== "default-settings" &&
        levelRaw !== "full-reset"
      ) {
        throw new Error("用法：lincode reset <factory-plugins|default-settings|full-reset> [--confirm] [--backup-first]");
      }
      const level: FactoryResetLevel = levelRaw;
      const confirm = hasFlag(rest, "--confirm", "--yes");
      const opts = {
        level,
        confirm,
        backupFirst: hasFlag(rest, "--backup-first"),
        clearSessions: hasFlag(rest, "--clear-sessions"),
        clearCredentials: hasFlag(rest, "--clear-credentials"),
        clearArtifacts: hasFlag(rest, "--clear-artifacts")
      };

      if (!confirm && level !== "factory-plugins") {
        const preview = await previewFactoryReset(profile, opts);
        if (asJson) {
          io.log(JSON.stringify(preview, null, 2));
        } else {
          io.log(`恢复出厂设置预览 (${preview.level} · ${preview.productName} v${preview.productVersion}):`);
          io.log(`  将删除 (${preview.willDelete.length} 项，约 ${formatBytes(preview.estimatedBytesToDelete)})`);
          for (const item of preview.willDelete.slice(0, 15)) io.log(`    - ${item}`);
          io.log(`  将恢复 (${preview.willRestore.length} 项)`);
          for (const item of preview.willRestore) io.log(`    - ${item}`);
          io.log(`  将保留 (${preview.willKeep.length} 项)`);
          for (const item of preview.willKeep) io.log(`    - ${item}`);
          io.log("确认执行请添加 --confirm（建议同时添加 --backup-first）。");
        }
        return 0;
      }

      const res = await executeFactoryReset(profile, opts);
      if (asJson) {
        io.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        if (res.backupPath) io.log(`重置前已自动备份: ${res.backupPath}`);
        io.log(`恢复出厂设置 (${res.level}) 已完成，共清理 ${res.deletedPaths.length} 项。`);
        for (const item of res.restoredItems) io.log(`  ✓ ${item}`);
      } else {
        io.error(`恢复出厂设置失败${res.rolledBack ? "（已自动回滚）" : ""}: ${res.error ?? "未知错误"}`);
      }
      return res.ok ? 0 : 1;
    }

    io.error(`未知维护命令: ${cmd}`);
    return 1;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (asJson) {
      io.log(JSON.stringify({ ok: false, error: msg }, null, 2));
    } else {
      io.error(`维护操作失败: ${msg}`);
    }
    return 1;
  }
}
