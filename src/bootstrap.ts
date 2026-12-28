/**
 * LinCode - 组合根与启动入口 (Bootstrap)
 *
 * 读取显式插件清单配置（JSON / YAML），结合 `.lincode/plugins/*.ts` 自动发现
 * 与开关持久化状态，通过 PluginRuntime 拓扑装配并启动整个系统。
 */

import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig,
  type AppConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig
} from "./config/app-config.ts";
import {
  findWorkspaceConfigFile,
  isWorkspacePluginEntry,
  loadWorkspaceConfigFile,
  applyConfigPatchFile,
  mergeWorkspaceAppConfig,
  normalizeWorkspaceStateDir,
  validateWorkspaceStoragePaths
} from "./config/workspace-config.ts";
import { applyBuiltinWorkspace, constrainBuiltinWorkspace, resolveSessionDir, resolveWorkspaceStateDir } from "./config/host-workspace.ts";
import { resolveWorkspaceTrust, type WorkspaceTrustMode } from "./config/workspace-trust.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "./core/path-guard.ts";
import {
  applyCliConfigOverrides,
  formatCliHelpText,
  parseBootstrapCliArgs
} from "./config/cli-args.ts";
import { resolveHeadlessPrompt, runHeadlessPrintTurn } from "./ui/headless.ts";
import { runAcpStdioServer } from "./ui/acp-server.ts";
import { parseSessionExportArgs, runSessionExport, SESSION_EXPORT_USAGE } from "./ui/session-export.ts";
import { resolveLinCodePackageRoot } from "./core/package-root.ts";
import { isSeaRuntime } from "./core/sea-assets.ts";
import { createPathAttachments } from "./context/attachments.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "./diagnostics/doctor.ts";
import { assertSupportedNodeVersion } from "./diagnostics/node-version.ts";
import {
  checkForUpdates,
  formatUpdateCheckLines,
  formatUpdateResultLines,
  initFrameworkLock,
  rollbackUpdate,
  runStartupAutoUpdate,
  runUpdate
} from "./updater/index.ts";
import { findLatestSessionId } from "./storage/jsonl-store.ts";
import { APP_VERSION } from "./version.ts";
import type { PluginDefinition } from "./contracts/plugin.ts";
import { ToolRegistryKey } from "./contracts/services.ts";
import { PluginRuntime } from "./runtime/plugin-runtime.ts";
import type { PluginRegistration } from "./runtime/dependency-graph.ts";
import {
  loadDisabledPluginIds,
  loadExternalPluginModule,
  scanLocalPluginFiles
} from "./runtime/plugin-discovery.ts";
import { loadNpmPluginModule } from "./runtime/package-loader.ts";
import { createBuiltinCatalog } from "./catalog.ts";
import {
  CORE_PROTECTED_PLUGIN_IDS,
  createPluginManagerPlugin,
  type PluginInventorySeed,
  type PluginManagerController
} from "./plugins/plugin-manager.ts";

export {
  createBuiltinCatalog,
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig,
  type AppConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig
};

export interface StartAppOptions {
  includeCli?: boolean | undefined;
  silentLogger?: boolean | undefined;
  rootDir?: string | undefined;
  applicationRootDir?: string | undefined;
  workspaceStateDir?: string | undefined;
  persistPluginState?: boolean | undefined;
  /**
   * 是否信任当前工作区。为 false 时不自动发现工作区内的本地插件。
   * 直接调用本函数的宿主默认信任（由宿主自行管理信任），CLI 启动入口会先完成首次信任确认。
   */
  workspaceTrusted?: boolean | undefined;
  /**
   * 下游应用宿主静态注入的额外插件工厂表（用于 SEA 单文件态或零磁盘扫描装配应用内插件）。
   */
  extraBuiltinPlugins?:
    | ReadonlyMap<string, () => PluginDefinition<unknown>>
    | Readonly<Record<string, () => PluginDefinition<unknown>>>
    | undefined;
}

export interface ApplicationHostOptions {
  workspaceDir?: string | undefined;
  applicationRootDir?: string | undefined;
  workspaceStateDir?: string | undefined;
  defaultConfigPath?: string | undefined;
  argv?: readonly string[] | undefined;
  /** 首次进入含本地插件/配置的工作区时的处理方式，默认 prompt（仅在交互式终端弹出确认） */
  workspaceTrust?: WorkspaceTrustMode | undefined;
  /** 下游应用宿主静态注入的额外插件工厂表 */
  extraBuiltinPlugins?: StartAppOptions["extraBuiltinPlugins"];
}

export interface ResolveBootstrapAppConfigOptions extends Pick<ApplicationHostOptions, "workspaceDir" | "workspaceStateDir"> {
  configPath: string;
  disableLocalConfig?: boolean | undefined;
}

export async function startFromAppConfig(
  appConfig: AppConfig,
  options: StartAppOptions = {}
): Promise<PluginRuntime> {
  // 装配任何插件之前先确认运行时版本受支持，避免在不满足要求的 Node.js 上出现难排查的半失效状态
  assertSupportedNodeVersion();
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const applicationRootDir = resolve(options.applicationRootDir ?? rootDir);
  const stateName = normalizeWorkspaceStateDir(options.workspaceStateDir);
  const stateDir = await resolveWorkspaceStateDir(rootDir, stateName);
  const stateFilePath =
    options.persistPluginState === false
      ? undefined
      : await resolveSafeWritePath(rootDir, resolve(stateDir, "plugins-state.json"));

  const runtime = new PluginRuntime(
    options.silentLogger
      ? () => ({ info: () => {}, warn: () => {}, error: () => {} })
      : undefined
  );

  const persistedDisabled = stateFilePath
    ? await loadDisabledPluginIds(stateFilePath)
    : new Set<string>();

  // 未信任的工作区不加载本地插件（工作区配置此时也不会被合并）
  const autoDiscoverEnabled =
    options.workspaceTrusted !== false && appConfig.autoDiscover?.enabled !== false;
  const autoDiscoverDirs =
    appConfig.autoDiscover?.dirs && appConfig.autoDiscover.dirs.length > 0
      ? appConfig.autoDiscover.dirs
      : [`${stateName}/plugins`];
  const autoDiscoverDisabledSet = new Set(appConfig.autoDiscover?.disabled ?? []);

  const inventorySeeds: PluginInventorySeed[] = [];
  let controllerRef: PluginManagerController | undefined;

  const catalog = createBuiltinCatalog(
    async () => {
      await runtime.shutdown();
    },
    undefined,
    { workspaceDir: rootDir, workspaceStateDir: stateName }
  );

  const extraPluginMap = new Map<string, () => PluginDefinition<unknown>>();
  if (options.extraBuiltinPlugins) {
    const entries = options.extraBuiltinPlugins instanceof Map
      ? Array.from(options.extraBuiltinPlugins.entries())
      : Object.entries(options.extraBuiltinPlugins);
    for (const [id, factory] of entries) {
      extraPluginMap.set(id, factory);
      if (!catalog.has(id)) {
        catalog.set(id, factory);
      }
    }
  }

  const listToolNames = (): readonly string[] => {
    if (!runtime.hasService(ToolRegistryKey)) {
      return [];
    }
    return runtime.getService(ToolRegistryKey).list().map((t) => t.name);
  };

  // 为 plugin-manager 构造延迟绑定的控制器，避免循环初始化
  const managerController: PluginManagerController = {
    rootDir,
    autoDiscoverEnabled,
    autoDiscoverDirs,
    stateFilePath,
    initialRecords: inventorySeeds,
    mountPlugin: (reg) => runtime.mount(reg),
    unmountPlugin: (id) => runtime.unmount(id),
    reloadPlugin: (reg) => runtime.reload(reg),
    getRuntimeInfo: (id) => runtime.listPlugins().find((p) => p.id === id),
    listRuntimePlugins: () => runtime.listPlugins(),
    createBuiltinPlugin: (id) => catalog.get(id)?.(),
    listToolNames,
    registryManifests: appConfig.registry?.manifests
  };
  controllerRef = managerController;
  catalog.set(
    "plugin-manager",
    () => createPluginManagerPlugin({ controller: controllerRef }) as PluginDefinition<unknown>
  );

  const explicitIds = new Set<string>();
  const explicitPaths = new Set<string>();
  const explicitRegistrations: PluginRegistration[] = [];
  const needsInstructions = options.applicationRootDir !== undefined ||
    appConfig.plugins.some((entry) => entry.id === "agent-loop" && entry.enabled !== false);
  if (needsInstructions && !appConfig.plugins.some((entry) => entry.id === "agent-instructions")) {
    const instructions = catalog.get("agent-instructions")!();
    explicitIds.add(instructions.id);
    explicitRegistrations.push({ plugin: instructions });
  }

  for (const entry of appConfig.plugins) {
    if ((entry.id === "cli" || entry.id === "cli-tui") && options.includeCli === false) {
      continue;
    }

    const isProtected = CORE_PROTECTED_PLUGIN_IDS.has(entry.id);
    const explicitDisabled =
      entry.enabled === false ||
      (entry.enabled === undefined && !isProtected && persistedDisabled.has(entry.id));

    if (entry.modulePath !== undefined) {
      const absPath = resolve(rootDir, entry.modulePath);
      explicitIds.add(entry.id);
      explicitPaths.add(absPath);

      if (explicitDisabled) {
        inventorySeeds.push({
          id: entry.id,
          version: "0.0.0",
          source: "configured",
          enabled: false,
          modulePath: entry.modulePath,
          config: entry.config,
          protected: isProtected
        });
        continue;
      }

      const safePath = options.applicationRootDir === undefined
        ? absPath
        : await resolveSafeExistingPath(rootDir, entry.modulePath);
      const def = await loadExternalPluginModule(safePath, entry.id, false);
      explicitIds.add(def.id);
      inventorySeeds.push({
        id: def.id,
        version: def.version,
        displayName: def.displayName,
        description: def.description,
        category: def.category,
        categoryLabel: def.categoryLabel,
        icon: def.icon,
        color: def.color,
        source: "configured",
        enabled: true,
        modulePath: entry.modulePath,
        config: entry.config,
        provides: (def.provides ?? []).map((k) => k.id),
        requires: (def.requires ?? []).map((k) => k.id),
        protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
      });
      explicitRegistrations.push({ plugin: def, config: entry.config });
      continue;
    }

    if (entry.packageName !== undefined) {
      const staticFactory = extraPluginMap.get(entry.id);
      if (staticFactory) {
        const def = staticFactory();
        explicitIds.add(entry.id);
        explicitIds.add(def.id);
        if (explicitDisabled) {
          inventorySeeds.push({
            id: entry.id,
            version: def.version,
            displayName: def.displayName,
            description: def.description,
            category: def.category,
            categoryLabel: def.categoryLabel,
            icon: def.icon,
            color: def.color,
            source: "builtin",
            enabled: false,
            config: entry.config,
            provides: (def.provides ?? []).map((k) => k.id),
            requires: (def.requires ?? []).map((k) => k.id),
            protected: isProtected
          });
          continue;
        }
        inventorySeeds.push({
          id: def.id,
          version: def.version,
          displayName: def.displayName,
          description: def.description,
          category: def.category,
          categoryLabel: def.categoryLabel,
          icon: def.icon,
          color: def.color,
          source: "builtin",
          enabled: true,
          config: entry.config,
          provides: (def.provides ?? []).map((k) => k.id),
          requires: (def.requires ?? []).map((k) => k.id),
          protected: isProtected
        });
        explicitRegistrations.push({ plugin: def, config: entry.config });
        continue;
      }

      explicitIds.add(entry.id);
      const npmPackage = {
        rootDir: isWorkspacePluginEntry(entry) ? rootDir : applicationRootDir,
        packageName: entry.packageName,
        fallbackId: entry.id,
        subpath: entry.subpath,
        allowedPackages: appConfig.registry?.allowedPackages,
        maxPermissionTier: appConfig.registry?.maxPermissionTier,
        overridePermissionTier: entry.permissionTier
      };
      if (explicitDisabled) {
        inventorySeeds.push({
          id: entry.id,
          version: "0.0.0",
          source: "package",
          packageName: entry.packageName,
          npmPackage,
          config: entry.config,
          permissionTier: entry.permissionTier,
          enabled: false
        });
        continue;
      }

      const loadedPkg = await loadNpmPluginModule(npmPackage);
      explicitIds.add(loadedPkg.definition.id);
      explicitPaths.add(loadedPkg.entryAbsPath);
      inventorySeeds.push({
        id: loadedPkg.definition.id,
        version: loadedPkg.definition.version,
        displayName: loadedPkg.definition.displayName,
        description: loadedPkg.definition.description,
        category: loadedPkg.definition.category,
        categoryLabel: loadedPkg.definition.categoryLabel,
        icon: loadedPkg.definition.icon,
        color: loadedPkg.definition.color,
        source: "package",
        packageName: entry.packageName,
        npmPackage,
        permissionTier: loadedPkg.permissionTier,
        enabled: true,
        modulePath: loadedPkg.entryAbsPath,
        config: entry.config,
        provides: (loadedPkg.definition.provides ?? []).map((k) => k.id),
        requires: (loadedPkg.definition.requires ?? []).map((k) => k.id),
        protected: CORE_PROTECTED_PLUGIN_IDS.has(loadedPkg.definition.id)
      });
      explicitRegistrations.push({ plugin: loadedPkg.definition, config: entry.config });
      continue;
    }

    const factory = catalog.get(entry.id);
    if (!factory) {
      throw new Error(`未知插件 '${entry.id}'`);
    }

    const def = factory();
    const builtinConfig = applyBuiltinWorkspace(entry, rootDir, stateDir, stateName, options.workspaceTrusted !== false);
    const config = options.applicationRootDir === undefined
      ? builtinConfig
      : await constrainBuiltinWorkspace(rootDir, builtinConfig);
    explicitIds.add(entry.id);
    explicitIds.add(def.id);

    if (explicitDisabled) {
      inventorySeeds.push({
        id: entry.id,
        version: def.version,
        displayName: def.displayName,
        description: def.description,
        category: def.category,
        categoryLabel: def.categoryLabel,
        icon: def.icon,
        color: def.color,
        source: "builtin",
        enabled: false,
        config,
        provides: (def.provides ?? []).map((k) => k.id),
        requires: (def.requires ?? []).map((k) => k.id),
        protected: isProtected
      });
      continue;
    }

    inventorySeeds.push({
      id: def.id,
      version: def.version,
      displayName: def.displayName,
      description: def.description,
      category: def.category,
      categoryLabel: def.categoryLabel,
      icon: def.icon,
      color: def.color,
      source: "builtin",
      enabled: true,
      config,
      provides: (def.provides ?? []).map((k) => k.id),
      requires: (def.requires ?? []).map((k) => k.id),
      protected: isProtected
    });
    explicitRegistrations.push({ plugin: def, config });
  }

  // 扫描本地自动发现目录（如 `.lincode/plugins/*.ts`）
  const discoveredRegistrations: PluginRegistration[] = [];
  if (autoDiscoverEnabled) {
    const { candidates } = await scanLocalPluginFiles({
      rootDir,
      dirs: autoDiscoverDirs
    });

    for (const candidate of candidates) {
      if (explicitPaths.has(candidate.absPath)) {
        continue;
      }

      try {
        const def = await loadExternalPluginModule(candidate.absPath, candidate.fallbackId, false);
        if (explicitIds.has(def.id)) {
          if (!options.silentLogger) {
            console.warn(
              `[plugin-discovery] 本地插件 '${candidate.relPath}' 的 ID '${def.id}' 已被显式配置覆盖，已跳过`
            );
          }
          continue;
        }

        const isDisabled =
          autoDiscoverDisabledSet.has(def.id) || persistedDisabled.has(def.id);

        inventorySeeds.push({
          id: def.id,
          version: def.version,
          displayName: def.displayName,
          description: def.description,
          category: def.category,
          categoryLabel: def.categoryLabel,
          icon: def.icon,
          color: def.color,
          source: "discovered",
          enabled: !isDisabled,
          modulePath: candidate.relPath,
          provides: (def.provides ?? []).map((k) => k.id),
          requires: (def.requires ?? []).map((k) => k.id),
          protected: CORE_PROTECTED_PLUGIN_IDS.has(def.id)
        });

        if (!isDisabled) {
          discoveredRegistrations.push({ plugin: def });
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!options.silentLogger) {
          console.warn(`[plugin-discovery] 加载本地插件 '${candidate.relPath}' 失败: ${msg}`);
        }
        inventorySeeds.push({
          id: candidate.fallbackId,
          version: "0.0.0",
          source: "discovered",
          enabled: false,
          modulePath: candidate.relPath,
          loadError: msg
        });
      }
    }
  }

  // 统一对显式装配插件（builtin / modulePath / packageName）执行拓扑排序激活，
  // 通过生命周期激活前后快照为非内置插件记录其注册的工具名（供策略权限档位校验使用）
  const beforeToolsByPlugin = new Map<string, ReadonlySet<string>>();
  const trackHooks = {
    onBeforePluginActivate: (pluginId: string): void => {
      const seed = inventorySeeds.find((s) => s.id === pluginId);
      if (seed && seed.source !== "builtin") {
        beforeToolsByPlugin.set(pluginId, new Set(listToolNames()));
      }
    },
    onAfterPluginActivate: (pluginId: string): void => {
      const beforeTools = beforeToolsByPlugin.get(pluginId);
      if (!beforeTools) {
        return;
      }
      beforeToolsByPlugin.delete(pluginId);
      const addedTools = listToolNames().filter((name) => !beforeTools.has(name));
      const seed = inventorySeeds.find((s) => s.id === pluginId);
      if (seed && addedTools.length > 0) {
        seed.tools = addedTools;
      }
    }
  };

  if (discoveredRegistrations.length === 0) {
    await runtime.startAll(explicitRegistrations, trackHooks);
    return runtime;
  }

  // 先严格激活显式装配插件（暂缓 start），挂载自动发现插件后统一启动
  await runtime.startAll(explicitRegistrations, { skipStart: true, ...trackHooks });
  for (const reg of discoveredRegistrations) {
    const beforeTools = new Set(listToolNames());
    try {
      await runtime.mount(reg);
      const afterTools = listToolNames();
      const addedTools = afterTools.filter((name) => !beforeTools.has(name));
      const seed = inventorySeeds.find((s) => s.id === reg.plugin.id);
      if (seed && addedTools.length > 0) {
        seed.tools = addedTools;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!options.silentLogger) {
        console.warn(`[plugin-discovery] 挂载本地插件 '${reg.plugin.id}' 失败: ${msg}`);
      }
    }
  }
  await runtime.startDeferred();
  return runtime;
}

export async function resolveBootstrapAppConfig(options: ResolveBootstrapAppConfigOptions): Promise<{ appConfig: AppConfig; workspaceConfigPath?: string | undefined }> {
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const baseConfig = await loadAppConfigFile(options.configPath);
  if (options.disableLocalConfig) {
    return { appConfig: baseConfig };
  }

  const localConfigPath = await findWorkspaceConfigFile(workspaceDir, options.workspaceStateDir);
  if (!localConfigPath || resolve(localConfigPath) === resolve(options.configPath)) {
    return { appConfig: baseConfig };
  }

  const wsConfig = await loadWorkspaceConfigFile(localConfigPath);
  await validateWorkspaceStoragePaths(workspaceDir, wsConfig);
  const merged = mergeWorkspaceAppConfig(baseConfig, wsConfig);
  return { appConfig: merged, workspaceConfigPath: localConfigPath };
}

function resolveSessionDirectory(appConfig: AppConfig, workspaceDir: string, stateDir: string): string {
  const config: unknown = appConfig.plugins.find(
    (plugin) => plugin.id === "storage-jsonl" && plugin.enabled !== false
  )?.config;
  return resolveSessionDir(config, workspaceDir, stateDir);
}

export function runBootstrap(defaultConfigPath?: string): Promise<void>;
export function runBootstrap(options: ApplicationHostOptions): Promise<void>;
export async function runBootstrap(input: string | ApplicationHostOptions = {}): Promise<void> {
  const host = typeof input === "string" ? { defaultConfigPath: input } : input;
  const argv = host.argv ?? process.argv.slice(2);
  // 仅信息类命令（版本 / 帮助 / 自检）允许在不受支持的 Node.js 上执行；/doctor 会自行报告版本问题
  if (!argv.some((arg) => VERSION_CHECK_EXEMPT_FLAGS.has(arg))) {
    assertSupportedNodeVersion();
  }
  const workspaceDir = resolve(host.workspaceDir ?? process.cwd());
  const applicationRootDir = host.applicationRootDir ? resolve(host.applicationRootDir) : undefined;
  const defaultConfigPath = host.defaultConfigPath === undefined
    ? undefined
    : host.defaultConfigPath.startsWith("sea:")
      ? host.defaultConfigPath
      : resolve(applicationRootDir ?? process.cwd(), host.defaultConfigPath);
  const workspaceStateDir = normalizeWorkspaceStateDir(host.workspaceStateDir);
  const hostStart = {
    rootDir: workspaceDir,
    applicationRootDir,
    workspaceStateDir,
    ...(host.extraBuiltinPlugins ? { extraBuiltinPlugins: host.extraBuiltinPlugins } : {})
  };
  if (argv[0] === "export") {
    const options = parseSessionExportArgs(argv.slice(1));
    if (options.help) {
      console.log(SESSION_EXPORT_USAGE);
      return;
    }
    const configPath = options.configPath
      ? resolve(workspaceDir, options.configPath)
      : defaultConfigPath ?? resolve(applicationRootDir ?? resolveLinCodePackageRoot(import.meta.url), "configs/mock-readonly.json");
    const { appConfig } = await resolveBootstrapAppConfig({
      configPath,
      workspaceDir,
      workspaceStateDir,
      disableLocalConfig: options.disableLocalConfig
    });
    const stateDir = await resolveWorkspaceStateDir(workspaceDir, workspaceStateDir);
    await runSessionExport(options, workspaceDir, resolveSessionDirectory(appConfig, workspaceDir, stateDir));
    return;
  }
  const cli = parseBootstrapCliArgs(argv);
  if (cli.help) {
    console.log(formatCliHelpText(APP_VERSION));
    return;
  }
  if (cli.version) {
    console.log(`LinCode v${APP_VERSION}`);
    return;
  }

  const configPath = cli.configPath
    ? (cli.configPath.startsWith("sea:") ? cli.configPath : resolve(workspaceDir, cli.configPath))
    : defaultConfigPath ?? resolve(applicationRootDir ?? workspaceDir, "configs/mock-readonly.json");

  if (cli.doctor) {
    let baseConfig: AppConfig | undefined;
    try {
      baseConfig = await loadAppConfigFile(configPath);
    } catch {
      baseConfig = undefined;
    }
    const report = await runDoctorDiagnostics({ workspaceDir, workspaceStateDir, baseConfig });
    for (const line of formatDoctorReportLines(report)) {
      console.log(line);
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.initFrameworkLock) {
    const res = await initFrameworkLock({ projectRoot: workspaceDir });
    console.log(`[update] 已生成框架锁文件: ${res.lockPath ?? ".lincode/framework-lock.json"}`);
    console.log(
      `[update] 识别形态: ${res.lock.installMode} · 版本: v${res.lock.version} · 模块 (${res.lock.modules.length}): ${res.lock.modules.join(", ") || "(无)"}`
    );
    console.log(
      `[update] 命中受管文件 ${res.discovery.matchedFileCount} 个，跳过未包含的 LinCode 文件 ${res.discovery.skippedFrameworkFiles} 个`
    );
    return;
  }

  if (cli.rollbackUpdate) {
    const rb = await rollbackUpdate(host.workspaceDir);
    console.log(rb.message);
    if (!rb.rolledBack) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.checkUpdate) {
    const res = await checkForUpdates({ forceCheck: true, projectRoot: host.workspaceDir });
    for (const line of formatUpdateCheckLines(res)) {
      console.log(line);
    }
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cli.update) {
    const res = await runUpdate({
      projectRoot: host.workspaceDir,
      targetVersion: cli.updateTarget,
      method: cli.updateMethod,
      executePackageManager: cli.updateMethod === "npm" || cli.updateMethod === "pnpm" || cli.updateMethod === "yarn" || cli.updateMethod === "bun",
      dryRun: cli.dryRun,
      allowMajor: cli.allowMajor,
      conflictStrategy: cli.conflictStrategy,
      verifyTypecheck: true
    });
    for (const line of formatUpdateResultLines(res)) {
      console.log(line);
    }
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  // 工作区首次信任确认：仅在本地存在插件或工作区配置时介入，交互式终端下询问一次并记录
  const baseOnly = await resolveBootstrapAppConfig({
    configPath,
    workspaceDir,
    workspaceStateDir,
    disableLocalConfig: true
  });
  const trustItems = await detectWorkspaceLocalContent({
    workspaceDir,
    workspaceStateDir,
    baseConfig: baseOnly.appConfig,
    baseConfigPath: configPath
  });
  const trustMode: WorkspaceTrustMode =
    host.workspaceTrust ??
    (cli.trustWorkspace ? "trust" : cli.noTrustWorkspace ? "never" : "prompt");
  const canPrompt =
    trustMode === "prompt" &&
    !cli.print &&
    !cli.acp &&
    !cli.web &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true;
  const trust = await resolveWorkspaceTrust({
    workspaceDir,
    mode: trustMode,
    items: trustItems,
    interactive: canPrompt
  });
  const workspaceTrusted = trust.trusted;
  const resolved = workspaceTrusted
    ? await resolveBootstrapAppConfig({
        configPath,
        workspaceDir,
        workspaceStateDir,
        disableLocalConfig: cli.disableLocalConfig
      })
    : baseOnly;
  if (!workspaceTrusted && !cli.print) {
    console.error(
      `[工作区信任] 当前工作区未被信任，已跳过 ${trustItems.length} 项本地配置/插件。` +
        "确认来源可信后，可在交互式终端重新启动并选择信任，或使用 --trust-workspace。"
    );
  }

  // `--patch` 由用户在命令行显式提供，视为可信配置，叠加在工作区配置之上
  if (cli.patchPath) {
    resolved.appConfig = await applyConfigPatchFile(resolved.appConfig, resolve(workspaceDir, cli.patchPath));
  }
  if (cli.dumpConfig) {
    console.log(
      JSON.stringify(
        {
          version: APP_VERSION,
          workspaceDir,
          workspaceTrusted,
          workspaceConfigPath: resolved.workspaceConfigPath ?? null,
          patchPath: cli.patchPath ? resolve(workspaceDir, cli.patchPath) : null,
          appConfig: resolved.appConfig
        },
        null,
        2
      )
    );
    return;
  }

  // 默认启动期自动从 GitHub 探测新版本并更新（无头 --print、CI 与 --no-update-check 自动跳过）
  const startupUpdate = await runStartupAutoUpdate({
    projectRoot: host.workspaceDir,
    enabled: resolved.appConfig.update?.enabled,
    mode: resolved.appConfig.update?.mode ?? "auto",
    repo: resolved.appConfig.update?.repo,
    channel: resolved.appConfig.update?.channel,
    mirrorBaseUrl: resolved.appConfig.update?.mirrorBaseUrl,
    allowMajor: resolved.appConfig.update?.allowMajor,
    conflictStrategy: resolved.appConfig.update?.conflictStrategy,
    checkIntervalMinutes: resolved.appConfig.update?.checkIntervalMinutes,
    timeoutMs: resolved.appConfig.update?.timeoutMs,
    headless: cli.print || cli.acp,
    disableUpdateCheck: cli.noUpdateCheck || applicationRootDir !== undefined
  });
  if (startupUpdate.relaunched) {
    process.exitCode = startupUpdate.relaunchExitCode ?? 0;
    return;
  }

  let effectiveSessionId = cli.sessionId;
  if (cli.continueSession && !effectiveSessionId) {
    const stateDir = await resolveWorkspaceStateDir(workspaceDir, workspaceStateDir);
    effectiveSessionId = await findLatestSessionId(resolveSessionDirectory(resolved.appConfig, workspaceDir, stateDir));
  }

  const appConfig = applyCliConfigOverrides(resolved.appConfig, {
    web: cli.web,
    port: cli.port,
    headless: cli.print || cli.acp,
    sessionId: effectiveSessionId
  });

  if (cli.acp) {
    const runtime = await startFromAppConfig(appConfig, {
      includeCli: false,
      silentLogger: true,
      ...hostStart,
      workspaceTrusted
    });
    await runAcpStdioServer({ runtime });
    return;
  }

  if (cli.print) {
    const cliAttachments = createPathAttachments([...cli.images, ...cli.files]);
    const prompt =
      cliAttachments.length > 0 && (!cli.prompt || cli.prompt.trim() === "")
        ? "请分析附带的文件内容。"
        : await resolveHeadlessPrompt(cli.prompt);
    const runtime = await startFromAppConfig(appConfig, {
      includeCli: false,
      silentLogger: true,
      ...hostStart,
      workspaceTrusted
    });
    const execution = await runHeadlessPrintTurn({
      runtime,
      prompt,
      ...(cliAttachments.length > 0 ? { attachments: cliAttachments } : {}),
      sessionId: effectiveSessionId,
      json: cli.json
    });
    if (execution.exitCode !== 0) {
      process.exitCode = execution.exitCode;
    }
    return;
  }

  const runtime = await startFromAppConfig(appConfig, {
    includeCli: !cli.web,
    ...hostStart,
    workspaceTrusted
  });

  const hasCliTui =
    !cli.web && appConfig.plugins.some((p) => p.id === "cli-tui" && p.enabled !== false);
  if (!hasCliTui) {
    let shuttingDown = false;
    const shutdownOnce = (): void => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      void runtime.shutdown();
    };
    process.once("SIGINT", shutdownOnce);
    process.once("SIGTERM", shutdownOnce);
    if (process.env["LINCODE_DESKTOP_HOST"] === "1") {
      // 桌面宿主通过关闭子进程 stdin 管道请求优雅停机，避免孤儿进程残留
      process.stdin.resume();
      process.stdin.once("end", shutdownOnce);
      process.stdin.once("close", shutdownOnce);
    }
  }
}

/** 无需校验 Node.js 版本即可执行的命令行参数 */
const VERSION_CHECK_EXEMPT_FLAGS = new Set(["--version", "-v", "--help", "-h", "--doctor", "--dump-config"]);

/**
 * 列出工作区内会被自动加载的本地内容（本地插件文件、工作区配置），用于首次信任确认。
 * `--config` 显式指定的配置视为用户主动提供，不计入待确认项。
 */
async function detectWorkspaceLocalContent(options: {
  workspaceDir: string;
  workspaceStateDir: string;
  baseConfig: AppConfig;
  baseConfigPath: string;
}): Promise<string[]> {
  const items: string[] = [];
  if (options.baseConfig.autoDiscover?.enabled !== false) {
    const dirs =
      options.baseConfig.autoDiscover?.dirs && options.baseConfig.autoDiscover.dirs.length > 0
        ? options.baseConfig.autoDiscover.dirs
        : [`${options.workspaceStateDir}/plugins`];
    const { candidates } = await scanLocalPluginFiles({ rootDir: options.workspaceDir, dirs });
    items.push(...candidates.map((candidate) => candidate.relPath));
  }

  const workspaceConfigPath = await findWorkspaceConfigFile(
    options.workspaceDir,
    options.workspaceStateDir
  );
  if (workspaceConfigPath && resolve(workspaceConfigPath) !== resolve(options.baseConfigPath)) {
    items.push(relative(options.workspaceDir, workspaceConfigPath).replace(/\\/g, "/"));
  }
  return items;
}

const isDirectRun =
  !isSeaRuntime() &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runBootstrap().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[启动失败] ${msg}`);
    process.exitCode = 1;
  });
}
