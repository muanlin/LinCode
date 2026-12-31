/**
 * LinCode - 原厂插件恢复与独立系统诊断修复引擎
 *
 * 独立于普通插件运行时，不依赖大模型、网络或任何业务插件：
 * 即使工作区配置损坏、用户本地插件报错或 UI 无法启动，也可独立诊断并恢复到可靠基线。
 */

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseAppConfigText, type AppConfig } from "../config/app-config.ts";
import {
  findWorkspaceConfigFile,
  loadWorkspaceConfigFile,
  mergeWorkspaceAppConfig,
  validateWorkspaceStoragePaths
} from "../config/workspace-config.ts";
import { runDoctorDiagnostics, type DoctorCheckItem } from "../diagnostics/doctor.ts";
import { loadDisabledPluginIds, scanLocalPluginFiles } from "../runtime/plugin-discovery.ts";
import { summarizeJsonlSessionFile } from "../storage/jsonl-store.ts";
import { createBackup } from "./backup.ts";
import {
  atomicWriteBuffer,
  SnapshotTransaction,
  withMaintenanceLock
} from "./fs-safe.ts";
import type {
  FactoryPluginStatus,
  FactoryRestoreResult,
  MaintenanceProductProfile,
  RepairActionOutcome,
  RepairDiagnosis,
  RepairExecutionResult,
  RepairPlanItem
} from "./types.ts";

/** 从本地插件源码中静态提取插件 ID（不执行可能损坏的插件代码！） */
function extractDeclaredPluginIdStatic(source: string, fallbackId: string): string {
  const idMatch = /\bid\s*:\s*["']([^"']+)["']/.exec(source);
  if (idMatch?.[1]) return idMatch[1].trim();
  const nameExport = /\bexport\s+const\s+name\s*=\s*["']([^"']+)["']/.exec(source);
  if (nameExport?.[1]) return nameExport[1].trim();
  return fallbackId;
}

/** 轻量静态语法/结构体检：不执行用户插件，检测明显语法错误或空文件 */
function detectObviousPluginSourceBreakage(source: string): string | undefined {
  const trimmed = source.trim();
  if (!trimmed) return "插件文件为空";
  const hasExport =
    /\bexport\s+default\b/.test(trimmed) ||
    /\bexport\s+(?:async\s+)?function\b/.test(trimmed) ||
    /\bexport\s+(?:const|let|var)\b/.test(trimmed) ||
    /\bmodule\.exports\b/.test(trimmed);
  if (!hasExport) {
    return "插件文件缺少合法模块导出 (export default / export function / export const)";
  }
  return undefined;
}

function resolvePluginsStatePath(profile: MaintenanceProductProfile): string {
  return join(profile.workspaceDir, profile.workspaceStateDir, "plugins-state.json");
}

function resolveQuarantineDir(profile: MaintenanceProductProfile): string {
  return join(profile.workspaceDir, profile.workspaceStateDir, "plugins-quarantine");
}

/** 检查当前产品的全部原厂插件状态（是否被禁用、被本地插件同名覆盖或被工作区配置改写） */
export async function inspectFactoryPlugins(
  profile: MaintenanceProductProfile
): Promise<FactoryPluginStatus[]> {
  const factorySet = new Set(profile.factoryPluginIds);
  const statePath = resolvePluginsStatePath(profile);
  const disabledSet = await loadDisabledPluginIds(statePath);

  const shadowedMap = new Map<string, string>();
  const { candidates } = await scanLocalPluginFiles({
    rootDir: profile.workspaceDir,
    dirs: [`${profile.workspaceStateDir}/plugins`]
  });
  for (const cand of candidates) {
    try {
      const src = await readFile(cand.absPath, "utf8");
      const declaredId = extractDeclaredPluginIdStatic(src, cand.fallbackId);
      if (factorySet.has(declaredId) || factorySet.has(cand.fallbackId)) {
        const key = factorySet.has(declaredId) ? declaredId : cand.fallbackId;
        shadowedMap.set(key, cand.relPath);
      }
    } catch {
      // 忽略读取异常
    }
  }

  const overriddenSet = new Set<string>();
  try {
    const wsPath = await findWorkspaceConfigFile(profile.workspaceDir, profile.workspaceStateDir);
    if (wsPath) {
      const wsCfg = await loadWorkspaceConfigFile(wsPath);
      for (const entry of wsCfg.plugins) {
        if (factorySet.has(entry.id)) {
          overriddenSet.add(entry.id);
        }
      }
    }
  } catch {
    // 损坏的工作区配置由 diagnoseSystem 处理
  }

  return profile.factoryPluginIds.map((pluginId): FactoryPluginStatus => {
    const disabledInState = disabledSet.has(pluginId);
    const shadowedByLocalFile = shadowedMap.get(pluginId);
    const overriddenInWorkspaceConfig = overriddenSet.has(pluginId);
    const status = shadowedByLocalFile
      ? "shadowed"
      : overriddenInWorkspaceConfig
        ? "config-overridden"
        : disabledInState
          ? "disabled"
          : "factory";
    return {
      pluginId,
      isFactory: true,
      disabledInState,
      ...(shadowedByLocalFile !== undefined ? { shadowedByLocalFile } : {}),
      overriddenInWorkspaceConfig,
      status
    };
  });
}

/**
 * 将单个或全部原厂插件恢复为当前安装版本的原厂实现与默认配置。
 * - 不触碰其他未冲突的第三方插件；
 * - 被本地插件同名替换的原厂插件，原本地文件移入 plugins-quarantine 而非静默丢失；
 * - 全程在维护锁 + 快照事务内执行，失败可完整回滚。
 */
export async function restoreFactoryPlugins(
  profile: MaintenanceProductProfile,
  options: { readonly pluginId?: string | undefined; readonly all?: boolean | undefined } = {}
): Promise<FactoryRestoreResult> {
  const factorySet = new Set(profile.factoryPluginIds);
  const targets =
    options.pluginId && !options.all
      ? [options.pluginId.trim()]
      : [...profile.factoryPluginIds];

  for (const id of targets) {
    if (!factorySet.has(id)) {
      throw new Error(`'${id}' 不在产品 '${profile.productName}' 的原厂插件基线列表中`);
    }
  }
  const targetSet = new Set(targets);

  return withMaintenanceLock(profile.lockFilePath, async () => {
    const tx = new SnapshotTransaction();
    const restoredSet = new Set<string>();
    const quarantinedFiles: { from: string; to: string }[] = [];
    const preservedThirdPartyPlugins: string[] = [];
    const notes: string[] = [];
    let stateUpdated = false;
    let configUpdated = false;

    try {
      // 1. 恢复 plugins-state.json 中被禁用的目标原厂插件（保留其他插件开关状态）
      const statePath = resolvePluginsStatePath(profile);
      if (existsSync(statePath)) {
        const disabled = await loadDisabledPluginIds(statePath);
        let removedAny = false;
        for (const id of targetSet) {
          if (disabled.delete(id)) {
            restoredSet.add(id);
            removedAny = true;
          }
        }
        if (removedAny) {
          await tx.write(
            statePath,
            `${JSON.stringify({ version: 1, disabled: [...disabled].sort() }, null, 2)}\n`
          );
          stateUpdated = true;
        }
      }

      // 2. 隔离工作区本地插件目录中覆盖目标原厂插件的替代实现，保留无关第三方插件
      const { candidates } = await scanLocalPluginFiles({
        rootDir: profile.workspaceDir,
        dirs: [`${profile.workspaceStateDir}/plugins`]
      });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      for (const cand of candidates) {
        const src = await readFile(cand.absPath, "utf8").catch(() => "");
        const declaredId = extractDeclaredPluginIdStatic(src, cand.fallbackId);
        const matchedId = targetSet.has(declaredId)
          ? declaredId
          : targetSet.has(cand.fallbackId)
            ? cand.fallbackId
            : undefined;
        if (matchedId) {
          const destDir = join(resolveQuarantineDir(profile), stamp);
          await mkdir(destDir, { recursive: true });
          const dest = join(destDir, basename(cand.absPath));
          await tx.write(dest, await readFile(cand.absPath));
          await tx.remove(cand.absPath);
          quarantinedFiles.push({ from: cand.absPath, to: dest });
          restoredSet.add(matchedId);
        } else {
          preservedThirdPartyPlugins.push(declaredId);
        }
      }

      // 3. 清理工作区 config.{yaml,yml,json} 中针对目标原厂插件的覆盖项（保留其他配置与第三方插件）
      try {
        const wsPath = await findWorkspaceConfigFile(profile.workspaceDir, profile.workspaceStateDir);
        if (wsPath) {
          const rawText = await readFile(wsPath, "utf8");
          const parsed = parseAppConfigText(rawText, wsPath, { allowOptionalPlugins: true });
          const keptPlugins = parsed.plugins.filter((entry) => !targetSet.has(entry.id));
          if (keptPlugins.length !== parsed.plugins.length) {
            for (const entry of parsed.plugins) {
              if (targetSet.has(entry.id)) restoredSet.add(entry.id);
            }
            const nextCfg: AppConfig = {
              ...parsed,
              plugins: keptPlugins
            };
            // 若原为 yaml 但移除了条目，保持合法 JSON（LinCode 与 YAML 解析器均兼容，或转为 .json 并隔离旧文件）
            if (wsPath.endsWith(".json")) {
              await tx.write(wsPath, `${JSON.stringify(nextCfg, null, 2)}\n`);
            } else {
              const jsonPath = join(profile.workspaceDir, profile.workspaceStateDir, "config.json");
              await tx.write(jsonPath, `${JSON.stringify(nextCfg, null, 2)}\n`);
              await tx.remove(wsPath);
              notes.push(`已将清理后的工作区配置规范化保存为 ${profile.workspaceStateDir}/config.json`);
            }
            configUpdated = true;
          }
        }
      } catch (err: unknown) {
        notes.push(
          `工作区配置存在语法/安全错误，请先运行系统修复: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      return {
        ok: true,
        restoredPlugins: [...restoredSet].sort(),
        quarantinedFiles,
        preservedThirdPartyPlugins,
        configUpdated,
        stateUpdated,
        notes
      };
    } catch (err: unknown) {
      await tx.rollback();
      throw err;
    }
  });
}

/** 全面系统诊断（复用 doctor，覆盖运行环境、安装完整性、配置、插件依赖与会话存储） */
export async function diagnoseSystem(profile: MaintenanceProductProfile): Promise<RepairDiagnosis> {
  const doctor = await runDoctorDiagnostics({
    workspaceDir: profile.workspaceDir,
    workspaceStateDir: profile.workspaceStateDir,
    baseConfig: profile.factoryConfig
  });

  const checks: DoctorCheckItem[] = [...doctor.checks];
  const plan: RepairPlanItem[] = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;

  // 1. 应用安装完整性（只读校验 package.json 与核心入口）
  const pkgPath = join(profile.applicationRootDir, "package.json");
  const hasEntry =
    existsSync(join(profile.applicationRootDir, "src", "bootstrap.ts")) ||
    existsSync(join(profile.applicationRootDir, "dist", "src", "bootstrap.js"));
  if (existsSync(pkgPath) && hasEntry) {
    checks.push({
      id: "install-integrity",
      label: "应用安装完整性",
      status: "ok",
      detail: `${profile.productName} v${profile.productVersion} 安装根目录完好 (${profile.applicationRootDir})`
    });
  } else {
    checks.push({
      id: "install-integrity",
      label: "应用安装完整性",
      status: "fail",
      detail: `应用安装根目录缺少核心清单或入口文件: ${profile.applicationRootDir}`
    });
    plan.push({
      id: nextId("install"),
      domain: "install",
      severity: "error",
      title: "应用安装文件缺失",
      detail: "安装目录核心文件缺失，需重新安装应用安装包（维护工具不会覆盖安装目录）。",
      targetPath: profile.applicationRootDir,
      autoFixable: false,
      actionKind: "none"
    });
  }

  // 2. 工作区配置文件损坏或越界（从 doctor 检查承接生成自动修复项）
  const wsCheck = doctor.checks.find((c) => c.id === "workspace-config");
  if (wsCheck?.status === "fail") {
    const wsCandidates = ["config.yaml", "config.yml", "config.json"].map((n) =>
      join(profile.workspaceDir, profile.workspaceStateDir, n)
    );
    const brokenWsPath = wsCandidates.find((p) => existsSync(p));
    plan.push({
      id: nextId("ws-cfg"),
      domain: "config",
      severity: "error",
      title: `隔离损坏的工作区配置 (${profile.workspaceStateDir}/config.*)`,
      detail: wsCheck.detail,
      ...(brokenWsPath ? { targetPath: brokenWsPath } : {}),
      autoFixable: Boolean(brokenWsPath),
      actionKind: brokenWsPath ? "quarantine-corrupt-config" : "none"
    });
  }

  // 3. 关键 JSON 状态与用户配置文件校验（不读取明文密钥）
  const jsonTargets: { label: string; path: string }[] = [
    { label: "插件开关状态 (plugins-state.json)", path: resolvePluginsStatePath(profile) },
    { label: "模型配置 (models.json)", path: join(profile.homeDir, "models.json") },
    { label: "CLI 偏好 (cli-prefs.json)", path: join(profile.homeDir, "cli-prefs.json") },
    { label: "桌面端偏好 (desktop-prefs.json)", path: join(profile.homeDir, "desktop-prefs.json") }
  ];
  let jsonFailures = 0;
  for (const item of jsonTargets) {
    if (!existsSync(item.path)) continue;
    try {
      const raw = await readFile(item.path, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("根节点不是 JSON 对象");
      }
    } catch (err: unknown) {
      jsonFailures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      plan.push({
        id: nextId("json"),
        domain: "config",
        severity: "error",
        title: `修复损坏的 ${item.label}`,
        detail: `${item.path} JSON 解析失败: ${msg}`,
        targetPath: item.path,
        autoFixable: true,
        actionKind: "quarantine-corrupt-json"
      });
    }
  }
  checks.push({
    id: "json-configs",
    label: "配置与状态文件完整性",
    status: jsonFailures === 0 ? "ok" : "fail",
    detail: jsonFailures === 0 ? "全部已存在的用户与状态 JSON 文件格式有效" : `发现 ${jsonFailures} 个损坏的 JSON 配置文件`
  });

  // 4. 本地插件静态体检与原厂插件冲突/禁用检测
  const factorySet = new Set(profile.factoryPluginIds);
  const { candidates } = await scanLocalPluginFiles({
    rootDir: profile.workspaceDir,
    dirs: [`${profile.workspaceStateDir}/plugins`]
  });
  let pluginIssues = 0;
  for (const cand of candidates) {
    try {
      const src = await readFile(cand.absPath, "utf8");
      const broken = detectObviousPluginSourceBreakage(src);
      if (broken) {
        pluginIssues += 1;
        plan.push({
          id: nextId("plugin-broken"),
          domain: "plugins",
          severity: "error",
          title: `隔离异常本地插件 ${cand.relPath}`,
          detail: broken,
          targetPath: cand.absPath,
          autoFixable: true,
          actionKind: "quarantine-broken-plugin"
        });
        continue;
      }
      const declaredId = extractDeclaredPluginIdStatic(src, cand.fallbackId);
      if (factorySet.has(declaredId)) {
        pluginIssues += 1;
        plan.push({
          id: nextId("plugin-shadow"),
          domain: "plugins",
          severity: "warn",
          title: `恢复被本地文件覆盖的原厂插件 '${declaredId}'`,
          detail: `本地文件 ${cand.relPath} 覆盖了原厂插件 '${declaredId}'`,
          targetPath: cand.absPath,
          autoFixable: true,
          actionKind: "quarantine-broken-plugin"
        });
      }
    } catch (err: unknown) {
      pluginIssues += 1;
      plan.push({
        id: nextId("plugin-read"),
        domain: "plugins",
        severity: "error",
        title: `隔离不可读本地插件 ${cand.relPath}`,
        detail: err instanceof Error ? err.message : String(err),
        targetPath: cand.absPath,
        autoFixable: true,
        actionKind: "quarantine-broken-plugin"
      });
    }
  }

  // 检查核心受保护原厂插件是否被意外禁用
  const statePath = resolvePluginsStatePath(profile);
  if (existsSync(statePath)) {
    try {
      const disabled = await loadDisabledPluginIds(statePath);
      const criticalIds = new Set(["agent-loop", "tools", "context-basic", "commands", "plugin-manager", "model-manager"]);
      for (const id of disabled) {
        if (factorySet.has(id) && criticalIds.has(id)) {
          pluginIssues += 1;
          plan.push({
            id: nextId("plugin-enable"),
            domain: "plugins",
            severity: "error",
            title: `重新启用被禁用的核心原厂插件 '${id}'`,
            detail: `核心原厂插件 '${id}' 在 plugins-state.json 中被禁用，可能导致系统无法正常启动`,
            targetPath: statePath,
            autoFixable: true,
            actionKind: "reenable-factory-plugin"
          });
        }
      }
    } catch {
      // JSON 损坏已在上面报告
    }
  }

  checks.push({
    id: "plugins-health",
    label: "插件与原厂基线健康检查",
    status: pluginIssues === 0 ? "ok" : "warn",
    detail: pluginIssues === 0 ? "未发现损坏或覆盖核心基线的本地插件" : `发现 ${pluginIssues} 项插件异常或原厂覆盖`
  });

  // 5. 会话 JSONL 存储健康检查（检测尾部半行与中间损坏）
  let sessionErrors = 0;
  let sessionTailWarns = 0;
  if (existsSync(profile.sessionsDir)) {
    const files = await readdir(profile.sessionsDir, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
      const abs = join(profile.sessionsDir, f.name);
      const sid = basename(f.name, ".jsonl");
      try {
        await summarizeJsonlSessionFile(abs, sid);
        const raw = await readFile(abs, "utf8");
        const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== "");
        if (lines.length > 0) {
          try {
            JSON.parse(lines[lines.length - 1]!);
          } catch {
            sessionTailWarns += 1;
            plan.push({
              id: nextId("session-tail"),
              domain: "sessions",
              severity: "warn",
              title: `裁剪会话 ${f.name} 尾部残缺行`,
              detail: "最后一行 JSON 不完整（通常由异常断电/强制退出导致），裁剪后可保留全部有效历史",
              targetPath: abs,
              autoFixable: true,
              actionKind: "repair-session-tail"
            });
          }
        }
      } catch (err: unknown) {
        sessionErrors += 1;
        plan.push({
          id: nextId("session-corrupt"),
          domain: "sessions",
          severity: "error",
          title: `隔离损坏会话文件 ${f.name}`,
          detail: err instanceof Error ? err.message : String(err),
          targetPath: abs,
          autoFixable: true,
          actionKind: "quarantine-corrupt-session"
        });
      }
    }
  }
  checks.push({
    id: "sessions-health",
    label: "会话存储完整性",
    status: sessionErrors > 0 ? "fail" : sessionTailWarns > 0 ? "warn" : "ok",
    detail:
      sessionErrors > 0
        ? `发现 ${sessionErrors} 个损坏会话文件`
        : sessionTailWarns > 0
          ? `发现 ${sessionTailWarns} 个存在尾部半行的会话文件（可无损裁剪修复）`
          : "会话存储完整"
  });

  const hasFail = checks.some((c) => c.status === "fail");
  const canBootNormally = !plan.some((p) => p.severity === "error");

  return {
    productId: profile.productId,
    productName: profile.productName,
    productVersion: profile.productVersion,
    nodeVersion: doctor.nodeVersion,
    workspaceDir: profile.workspaceDir,
    homeDir: profile.homeDir,
    generatedAt: new Date().toISOString(),
    healthy: !hasFail && plan.length === 0,
    canBootNormally,
    checks,
    plan
  };
}

/** 按修复计划执行真实修复，支持干跑预览、先备份与修复后复检 */
export async function repairSystem(
  profile: MaintenanceProductProfile,
  options: {
    readonly dryRun?: boolean | undefined;
    readonly actionIds?: readonly string[] | undefined;
    readonly createBackupFirst?: boolean | undefined;
  } = {}
): Promise<RepairExecutionResult> {
  const before = await diagnoseSystem(profile);
  const selectedIds = options.actionIds ? new Set(options.actionIds) : undefined;
  const targets = before.plan.filter(
    (item) => item.autoFixable && (!selectedIds || selectedIds.has(item.id))
  );

  if (options.dryRun || targets.length === 0) {
    return {
      ok: before.canBootNormally,
      dryRun: options.dryRun === true,
      before,
      actions: targets.map((t) => ({
        actionId: t.id,
        title: t.title,
        ok: true,
        detail: options.dryRun ? `[预览] 将执行：${t.title}` : "无需修复"
      })),
      after: before
    };
  }

  let backupPath: string | undefined;
  if (options.createBackupFirst) {
    const bk = await createBackup(profile);
    backupPath = bk.backupPath;
  }

  const actions = await withMaintenanceLock(profile.lockFilePath, async () => {
    const tx = new SnapshotTransaction();
    const outcomes: RepairActionOutcome[] = [];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

    try {
      for (const item of targets) {
        if (!item.targetPath || !existsSync(item.targetPath)) {
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: "目标文件已不存在，无需处理"
          });
          continue;
        }

        if (item.actionKind === "quarantine-corrupt-config" || item.actionKind === "quarantine-corrupt-json") {
          const quarantineTo = `${item.targetPath}.corrupt-${stamp}.bak`;
          await tx.write(quarantineTo, await readFile(item.targetPath));
          if (item.targetPath.endsWith("plugins-state.json")) {
            await tx.write(item.targetPath, `${JSON.stringify({ version: 1, disabled: [] }, null, 2)}\n`);
          } else if (item.targetPath.endsWith("cli-prefs.json") || item.targetPath.endsWith("desktop-prefs.json")) {
            await tx.write(item.targetPath, `${JSON.stringify({ version: 1 }, null, 2)}\n`);
          } else if (item.targetPath.endsWith("models.json")) {
            await tx.write(item.targetPath, `${JSON.stringify({ version: 1, providers: {} }, null, 2)}\n`);
          } else {
            await tx.remove(item.targetPath);
          }
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: `已隔离损坏文件并恢复有效默认值`,
            quarantinedTo: quarantineTo
          });
        } else if (item.actionKind === "quarantine-broken-plugin") {
          const qDir = join(resolveQuarantineDir(profile), stamp);
          await mkdir(qDir, { recursive: true });
          const dest = join(qDir, basename(item.targetPath));
          await tx.write(dest, await readFile(item.targetPath));
          await tx.remove(item.targetPath);
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: `已将问题插件移至隔离区`,
            quarantinedTo: dest
          });
        } else if (item.actionKind === "reenable-factory-plugin") {
          const disabled = await loadDisabledPluginIds(item.targetPath);
          const match = /'([^']+)'/.exec(item.title);
          if (match?.[1]) disabled.delete(match[1]);
          await tx.write(
            item.targetPath,
            `${JSON.stringify({ version: 1, disabled: [...disabled].sort() }, null, 2)}\n`
          );
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: `已重新启用核心原厂插件`
          });
        } else if (item.actionKind === "repair-session-tail") {
          const raw = await readFile(item.targetPath, "utf8");
          const lines = raw.split(/\r?\n/);
          while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
          if (lines.length > 0) lines.pop();
          await tx.write(item.targetPath, lines.length > 0 ? `${lines.join("\n")}\n` : "");
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: "已裁剪末尾残缺半行并保留全部有效历史"
          });
        } else if (item.actionKind === "quarantine-corrupt-session") {
          const quarantineTo = `${item.targetPath}.corrupt-${stamp}.bak`;
          await tx.write(quarantineTo, await readFile(item.targetPath));
          await tx.remove(item.targetPath);
          outcomes.push({
            actionId: item.id,
            title: item.title,
            ok: true,
            detail: "已隔离损坏会话文件",
            quarantinedTo: quarantineTo
          });
        }
      }
      return outcomes;
    } catch (err: unknown) {
      await tx.rollback();
      throw err;
    }
  });

  const after = await diagnoseSystem(profile);
  return {
    ok: after.canBootNormally,
    dryRun: false,
    ...(backupPath !== undefined ? { backupPath } : {}),
    before,
    actions,
    after
  };
}

/** 格式化诊断与修复计划为终端可读文本 */
export function formatRepairDiagnosisLines(diag: RepairDiagnosis): string[] {
  const lines: string[] = [
    `${diag.productName} 系统诊断与修复 v${diag.productVersion} (${diag.nodeVersion})`,
    `产品标识: ${diag.productId} | 工作区: ${diag.workspaceDir}`,
    ""
  ];
  for (const c of diag.checks) {
    const icon = c.status === "ok" ? "✓" : c.status === "warn" ? "!" : "✗";
    lines.push(`  [${icon}] ${c.label}: ${c.detail}`);
  }
  if (diag.plan.length > 0) {
    lines.push("", `修复计划 (${diag.plan.length} 项):`);
    for (const item of diag.plan) {
      lines.push(
        `  - [${item.severity.toUpperCase()}] (${item.id}) ${item.title}${item.autoFixable ? " [可自动修复]" : " [需人工处理]"}`
      );
      lines.push(`    ${item.detail}`);
    }
  } else {
    lines.push("", "诊断结论: 系统健康，无需修复。");
  }
  return lines;
}

export async function writeCleanDefaultFile(targetPath: string, data: unknown): Promise<void> {
  await atomicWriteBuffer(targetPath, `${JSON.stringify(data, null, 2)}\n`);
}
