/**
 * LinCode - 组合根与启动入口 (Bootstrap)
 *
 * 读取显式插件清单配置（JSON / YAML），结合 `.lincode/plugins/*.ts` 自动发现
 * 与开关持久化状态，通过 PluginRuntime 拓扑装配并启动整个系统。
 */

import { resolve } from "node:path";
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
  loadWorkspaceConfigFile,
  mergeWorkspaceAppConfig
} from "./config/workspace-config.ts";
import {
  applyCliConfigOverrides,
  formatCliHelpText,
  parseBootstrapCliArgs
} from "./config/cli-args.ts";
import { resolveHeadlessPrompt, runHeadlessPrintTurn } from "./cli/headless.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "./diagnostics/doctor.ts";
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
import { createMockModelPlugin } from "./plugins/model-mock.ts";
import { createOpenAIModelPlugin } from "./plugins/model-openai.ts";
import { createAnthropicModelPlugin } from "./plugins/model-anthropic.ts";
import {
  createDeepSeekModelPlugin,
  createGlmModelPlugin,
  createXfyunModelPlugin
} from "./plugins/model-presets.ts";
import { createReadOnlyPolicyPlugin } from "./plugins/policy-readonly.ts";
import { createLocalPolicyPlugin } from "./plugins/policy-local.ts";
import { createModePolicyPlugin } from "./plugins/policy-mode.ts";
import { createDenyApprovalPlugin } from "./plugins/approval-deny.ts";
import { createTuiApprovalPlugin } from "./plugins/approval-tui.ts";
import { createToolsPlugin } from "./plugins/tools.ts";
import { createCalculatorToolPlugin } from "./plugins/tool-calculator.ts";
import { createFilesReadToolPlugin } from "./plugins/tool-files-read.ts";
import { createFilesEditToolPlugin } from "./plugins/tool-files-edit.ts";
import { createFilesWriteToolPlugin } from "./plugins/tool-files-write.ts";
import { createFilesDeleteToolPlugin } from "./plugins/tool-files-delete.ts";
import { createCodeSearchToolPlugin } from "./plugins/tool-code-search.ts";
import { createShellToolPlugin } from "./plugins/tool-shell.ts";
import { createQuestionToolPlugin } from "./plugins/tool-question.ts";
import { createLocalSandboxPlugin } from "./plugins/sandbox-local.ts";
import { createDockerSandboxPlugin } from "./plugins/sandbox-docker.ts";
import { createPluginBuilderPlugin } from "./plugins/plugin-builder.ts";
import {
  CORE_PROTECTED_PLUGIN_IDS,
  createPluginManagerPlugin,
  type PluginInventorySeed,
  type PluginManagerController
} from "./plugins/plugin-manager.ts";
import { createMemorySessionPlugin } from "./plugins/session-memory.ts";
import { createJsonlSessionPlugin } from "./plugins/storage-jsonl.ts";
import { createCommandsPlugin } from "./plugins/commands.ts";
import { createModeManagerPlugin } from "./plugins/mode-manager.ts";
import { createTaskPlanPlugin } from "./plugins/task-plan.ts";
import { createSessionManagerPlugin } from "./plugins/session-manager.ts";
import { createBasicContextPlugin } from "./plugins/context-basic.ts";
import { createCompactionBasicPlugin } from "./plugins/compaction-basic.ts";
import { createAgentLoopPlugin } from "./plugins/agent-loop.ts";
import { createMcpClientPlugin } from "./plugins/mcp-client.ts";
import { createHooksPlugin } from "./plugins/hooks.ts";
import { createCliPlugin } from "./plugins/cli.ts";
import { createCliTuiPlugin } from "./plugins/cli-tui/index.ts";
import { createWebUiPlugin } from "./plugins/web-ui.ts";
import { createDialogSelectorPlugin } from "./plugins/dialog-selector.ts";
import { createModelSwitcherPlugin } from "./plugins/model-switcher.ts";
import { createTrajectoryPlugin } from "./plugins/trajectory.ts";
import { createSubagentPlugin } from "./plugins/subagent.ts";
import { createExternalSubagentPlugin } from "./plugins/subagent-external.ts";
import { createRagBasicPlugin } from "./plugins/rag-basic.ts";
import { createRemoteSandboxPlugin } from "./plugins/sandbox-remote.ts";
import { createNativeCToolPlugin } from "./plugins/tool-native-c.ts";

export {
  loadAppConfigFile,
  parseAppConfigText,
  validateAppConfig,
  type AppConfig,
  type AutoDiscoverConfig,
  type PluginEntryConfig
};

export type PluginFactory = (runtime: PluginRuntime) => PluginDefinition<never>;

export interface StartAppOptions {
  includeCli?: boolean | undefined;
  silentLogger?: boolean | undefined;
  rootDir?: string | undefined;
  persistPluginState?: boolean | undefined;
}

export function createBuiltinCatalog(
  onCliExit?: () => Promise<void>,
  pluginManagerController?: PluginManagerController
): Map<string, () => PluginDefinition<unknown>> {
  const catalog = new Map<string, () => PluginDefinition<unknown>>();
  catalog.set("model-mock", () => createMockModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-openai", () => createOpenAIModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-anthropic", () => createAnthropicModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-deepseek", () => createDeepSeekModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-glm", () => createGlmModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-xfyun", () => createXfyunModelPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-readonly", () => createReadOnlyPolicyPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-local", () => createLocalPolicyPlugin());
  catalog.set("policy-mode", () => createModePolicyPlugin() as PluginDefinition<unknown>);
  catalog.set("approval-deny", () => createDenyApprovalPlugin());
  catalog.set("approval-tui", () => createTuiApprovalPlugin());
  catalog.set("tools", () => createToolsPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-calculator", () => createCalculatorToolPlugin());
  catalog.set("tool-files-read", () => createFilesReadToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-edit", () => createFilesEditToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-write", () => createFilesWriteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-delete", () => createFilesDeleteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-code-search", () => createCodeSearchToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-shell", () => createShellToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-question", () => createQuestionToolPlugin());
  catalog.set("sandbox-local", () => createLocalSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-docker", () => createDockerSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("plugin-builder", () => createPluginBuilderPlugin() as PluginDefinition<unknown>);
  catalog.set(
    "plugin-manager",
    () =>
      createPluginManagerPlugin({ controller: pluginManagerController }) as PluginDefinition<unknown>
  );
  catalog.set("session-memory", () => createMemorySessionPlugin() as PluginDefinition<unknown>);
  catalog.set("storage-jsonl", () => createJsonlSessionPlugin() as PluginDefinition<unknown>);
  catalog.set("commands", () => createCommandsPlugin());
  catalog.set("mode-manager", () => createModeManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("task-plan", () => createTaskPlanPlugin());
  catalog.set("session-manager", () => createSessionManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("context-basic", () => createBasicContextPlugin() as PluginDefinition<unknown>);
  catalog.set("compaction-basic", () => createCompactionBasicPlugin() as PluginDefinition<unknown>);
  catalog.set("agent-loop", () => createAgentLoopPlugin() as PluginDefinition<unknown>);
  catalog.set("hooks", () => createHooksPlugin() as PluginDefinition<unknown>);
  catalog.set("mcp-client", () => createMcpClientPlugin() as PluginDefinition<unknown>);
  catalog.set("cli", () => createCliPlugin({ onExit: onCliExit }));
  catalog.set("dialog-selector", () => createDialogSelectorPlugin() as PluginDefinition<unknown>);
  catalog.set("model-switcher", () => createModelSwitcherPlugin() as PluginDefinition<unknown>);
  catalog.set("trajectory", () => createTrajectoryPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent", () => createSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent-external", () => createExternalSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("rag-basic", () => createRagBasicPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-remote", () => createRemoteSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-native-c", () => createNativeCToolPlugin() as PluginDefinition<unknown>);
  catalog.set("cli-tui", () => createCliTuiPlugin({ onExit: onCliExit }));
  // P16: Web UI 仅在配置显式装配时启动；includeCli === false 只过滤 cli/cli-tui，
  // 不影响显式配置的 web-ui（无头/测试场景可与 Web 控制面共存）
  catalog.set("web-ui", () => createWebUiPlugin() as PluginDefinition<unknown>);
  return catalog;
}

export async function startFromAppConfig(
  appConfig: AppConfig,
  options: StartAppOptions = {}
): Promise<PluginRuntime> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const stateFilePath =
    options.persistPluginState === false
      ? undefined
      : resolve(rootDir, ".lincode", "plugins-state.json");

  const runtime = new PluginRuntime(
    options.silentLogger
      ? () => ({ info: () => {}, warn: () => {}, error: () => {} })
      : undefined
  );

  const persistedDisabled = stateFilePath
    ? await loadDisabledPluginIds(stateFilePath)
    : new Set<string>();

  const autoDiscoverEnabled = appConfig.autoDiscover?.enabled !== false;
  const autoDiscoverDirs =
    appConfig.autoDiscover?.dirs && appConfig.autoDiscover.dirs.length > 0
      ? appConfig.autoDiscover.dirs
      : [".lincode/plugins"];
  const autoDiscoverDisabledSet = new Set(appConfig.autoDiscover?.disabled ?? []);

  const inventorySeeds: PluginInventorySeed[] = [];
  let controllerRef: PluginManagerController | undefined;

  const catalog = createBuiltinCatalog(
    async () => {
      await runtime.shutdown();
    },
    undefined
  );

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
  const packageRegistrations: PluginRegistration[] = [];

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

      const def = await loadExternalPluginModule(absPath, entry.id, false);
      explicitIds.add(def.id);
      inventorySeeds.push({
        id: def.id,
        version: def.version,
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
      explicitIds.add(entry.id);
      if (explicitDisabled) {
        inventorySeeds.push({
          id: entry.id,
          version: "0.0.0",
          source: "package",
          packageName: entry.packageName,
          permissionTier: entry.permissionTier,
          enabled: false
        });
        continue;
      }

      const loadedPkg = await loadNpmPluginModule({
        rootDir,
        packageName: entry.packageName,
        fallbackId: entry.id,
        subpath: entry.subpath,
        allowedPackages: appConfig.registry?.allowedPackages,
        maxPermissionTier: appConfig.registry?.maxPermissionTier,
        overridePermissionTier: entry.permissionTier
      });
      explicitIds.add(loadedPkg.definition.id);
      explicitPaths.add(loadedPkg.entryAbsPath);
      inventorySeeds.push({
        id: loadedPkg.definition.id,
        version: loadedPkg.definition.version,
        source: "package",
        packageName: entry.packageName,
        permissionTier: loadedPkg.permissionTier,
        enabled: true,
        modulePath: loadedPkg.entryAbsPath,
        config: entry.config,
        provides: (loadedPkg.definition.provides ?? []).map((k) => k.id),
        requires: (loadedPkg.definition.requires ?? []).map((k) => k.id),
        protected: CORE_PROTECTED_PLUGIN_IDS.has(loadedPkg.definition.id)
      });
      packageRegistrations.push({ plugin: loadedPkg.definition, config: entry.config });
      continue;
    }

    const factory = catalog.get(entry.id);
    if (!factory) {
      throw new Error(`未知插件 '${entry.id}'`);
    }

    const def = factory();
    explicitIds.add(entry.id);
    explicitIds.add(def.id);

    if (explicitDisabled) {
      inventorySeeds.push({
        id: entry.id,
        version: def.version,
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
      source: "builtin",
      enabled: true,
      config: entry.config,
      provides: (def.provides ?? []).map((k) => k.id),
      requires: (def.requires ?? []).map((k) => k.id),
      protected: isProtected
    });
    explicitRegistrations.push({ plugin: def, config: entry.config });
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

  if (packageRegistrations.length === 0 && discoveredRegistrations.length === 0) {
    await runtime.startAll(explicitRegistrations);
    return runtime;
  }

  // 先严格激活显式装配插件（暂缓 start），挂载 npm 包插件与自动发现插件后统一启动
  await runtime.startAll(explicitRegistrations, { skipStart: true });
  for (const reg of packageRegistrations) {
    const beforeTools = new Set(listToolNames());
    await runtime.mount(reg);
    const afterTools = listToolNames();
    const addedTools = afterTools.filter((name) => !beforeTools.has(name));
    const seed = inventorySeeds.find((s) => s.id === reg.plugin.id);
    if (seed && addedTools.length > 0) {
      seed.tools = addedTools;
    }
  }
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

export async function resolveBootstrapAppConfig(options: {
  configPath: string;
  workspaceDir?: string | undefined;
  disableLocalConfig?: boolean | undefined;
}): Promise<{ appConfig: AppConfig; workspaceConfigPath?: string | undefined }> {
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const baseConfig = await loadAppConfigFile(options.configPath);
  if (options.disableLocalConfig) {
    return { appConfig: baseConfig };
  }

  const localConfigPath = await findWorkspaceConfigFile(workspaceDir);
  if (!localConfigPath || resolve(localConfigPath) === resolve(options.configPath)) {
    return { appConfig: baseConfig };
  }

  const wsConfig = await loadWorkspaceConfigFile(localConfigPath);
  const merged = mergeWorkspaceAppConfig(baseConfig, wsConfig);
  return { appConfig: merged, workspaceConfigPath: localConfigPath };
}

export async function runBootstrap(defaultConfigPath?: string): Promise<void> {
  const cli = parseBootstrapCliArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(formatCliHelpText(APP_VERSION));
    return;
  }
  if (cli.version) {
    console.log(`LinCode v${APP_VERSION}`);
    return;
  }

  const workspaceDir = process.cwd();
  const configPath = cli.configPath
    ? resolve(cli.configPath)
    : defaultConfigPath ?? resolve(workspaceDir, "configs/mock-readonly.json");

  if (cli.doctor) {
    let baseConfig: AppConfig | undefined;
    try {
      baseConfig = await loadAppConfigFile(configPath);
    } catch {
      baseConfig = undefined;
    }
    const report = await runDoctorDiagnostics({ workspaceDir, baseConfig });
    for (const line of formatDoctorReportLines(report)) {
      console.log(line);
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const resolved = await resolveBootstrapAppConfig({
    configPath,
    workspaceDir,
    disableLocalConfig: cli.disableLocalConfig
  });

  let effectiveSessionId = cli.sessionId;
  if (cli.continueSession && !effectiveSessionId) {
    const jsonlEntry = resolved.appConfig.plugins.find(
      (p) => p.id === "storage-jsonl" && p.enabled !== false
    );
    const jsonlCfg =
      typeof jsonlEntry?.config === "object" &&
      jsonlEntry.config !== null &&
      !Array.isArray(jsonlEntry.config)
        ? (jsonlEntry.config as Record<string, unknown>)
        : undefined;
    const sessionDir =
      typeof jsonlCfg?.["dir"] === "string" && jsonlCfg["dir"].trim() !== ""
        ? resolve(jsonlCfg["dir"])
        : resolve(workspaceDir, ".lincode", "sessions");
    effectiveSessionId = await findLatestSessionId(sessionDir);
  }

  const appConfig = applyCliConfigOverrides(resolved.appConfig, {
    web: cli.web,
    port: cli.port,
    headless: cli.print,
    sessionId: effectiveSessionId
  });

  if (cli.print) {
    const prompt = await resolveHeadlessPrompt(cli.prompt);
    const runtime = await startFromAppConfig(appConfig, {
      includeCli: false,
      silentLogger: true,
      rootDir: workspaceDir
    });
    const execution = await runHeadlessPrintTurn({
      runtime,
      prompt,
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
    rootDir: workspaceDir
  });

  const hasCliTui =
    !cli.web && appConfig.plugins.some((p) => p.id === "cli-tui" && p.enabled !== false);
  if (!hasCliTui) {
    process.once("SIGINT", () => {
      void runtime.shutdown();
    });
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runBootstrap().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[启动失败] ${msg}`);
    process.exitCode = 1;
  });
}
