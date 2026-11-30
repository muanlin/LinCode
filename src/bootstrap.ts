/**
 * LinCode - 组合根与启动入口 (Bootstrap)
 *
 * 读取显式插件清单配置，通过 PluginRuntime 拓扑装配并启动整个系统。
 */

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { PluginDefinition } from "./contracts/plugin.ts";
import { PluginRuntime } from "./runtime/plugin-runtime.ts";
import type { PluginRegistration } from "./runtime/dependency-graph.ts";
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
import { createLocalSandboxPlugin } from "./plugins/sandbox-local.ts";
import { createDockerSandboxPlugin } from "./plugins/sandbox-docker.ts";
import { createPluginBuilderPlugin } from "./plugins/plugin-builder.ts";
import { createMemorySessionPlugin } from "./plugins/session-memory.ts";
import { createJsonlSessionPlugin } from "./plugins/storage-jsonl.ts";
import { createCommandsPlugin } from "./plugins/commands.ts";
import { createModeManagerPlugin } from "./plugins/mode-manager.ts";
import { createTaskPlanPlugin } from "./plugins/task-plan.ts";
import { createSessionManagerPlugin } from "./plugins/session-manager.ts";
import { createBasicContextPlugin } from "./plugins/context-basic.ts";
import { createAgentLoopPlugin } from "./plugins/agent-loop.ts";
import { createMcpClientPlugin } from "./plugins/mcp-client.ts";
import { createCliPlugin } from "./plugins/cli.ts";
import { createCliTuiPlugin } from "./plugins/cli-tui/index.ts";
import { createDialogSelectorPlugin } from "./plugins/dialog-selector.ts";
import { createModelSwitcherPlugin } from "./plugins/model-switcher.ts";
import { createTrajectoryPlugin } from "./plugins/trajectory.ts";
import { adaptPluginModule } from "./runtime/dsh-compat.ts";

export interface PluginEntryConfig {
  id: string;
  enabled?: boolean | undefined;
  modulePath?: string | undefined;
  config?: unknown;
}

export interface AppConfig {
  plugins: PluginEntryConfig[];
}

export type PluginFactory = (runtime: PluginRuntime) => PluginDefinition<never>;

export function createBuiltinCatalog(onCliExit?: () => Promise<void>): Map<string, () => PluginDefinition<unknown>> {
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
  catalog.set("sandbox-local", () => createLocalSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-docker", () => createDockerSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("plugin-builder", () => createPluginBuilderPlugin() as PluginDefinition<unknown>);
  catalog.set("session-memory", () => createMemorySessionPlugin() as PluginDefinition<unknown>);
  catalog.set("storage-jsonl", () => createJsonlSessionPlugin() as PluginDefinition<unknown>);
  catalog.set("commands", () => createCommandsPlugin());
  catalog.set("mode-manager", () => createModeManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("task-plan", () => createTaskPlanPlugin());
  catalog.set("session-manager", () => createSessionManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("context-basic", () => createBasicContextPlugin() as PluginDefinition<unknown>);
  catalog.set("agent-loop", () => createAgentLoopPlugin() as PluginDefinition<unknown>);
  catalog.set("mcp-client", () => createMcpClientPlugin() as PluginDefinition<unknown>);
  catalog.set("cli", () => createCliPlugin({ onExit: onCliExit }));
  catalog.set("dialog-selector", () => createDialogSelectorPlugin() as PluginDefinition<unknown>);
  catalog.set("model-switcher", () => createModelSwitcherPlugin() as PluginDefinition<unknown>);
  catalog.set("trajectory", () => createTrajectoryPlugin() as PluginDefinition<unknown>);
  catalog.set("cli-tui", () => createCliTuiPlugin({ onExit: onCliExit }));
  return catalog;
}

export function validateAppConfig(raw: unknown): AppConfig {
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { plugins?: unknown }).plugins)) {
    throw new Error("配置格式非法: 根节点必须包含 plugins 数组");
  }
  const plugins: PluginEntryConfig[] = [];
  for (const item of (raw as { plugins: unknown[] }).plugins) {
    if (typeof item !== "object" || item === null || typeof (item as { id?: unknown }).id !== "string") {
      throw new Error("配置格式非法: 每个插件项必须包含字符串 id");
    }
    const entry = item as { id: string; enabled?: unknown; modulePath?: unknown; config?: unknown };
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new Error(`插件 '${entry.id}' 的 enabled 字段必须是布尔值`);
    }
    if (entry.modulePath !== undefined && typeof entry.modulePath !== "string") {
      throw new Error(`插件 '${entry.id}' 的 modulePath 字段必须是字符串`);
    }
    plugins.push({
      id: entry.id,
      enabled: entry.enabled as boolean | undefined,
      modulePath: entry.modulePath as string | undefined,
      config: entry.config
    });
  }
  return { plugins };
}

export async function startFromAppConfig(
  appConfig: AppConfig,
  options: { includeCli?: boolean | undefined; silentLogger?: boolean | undefined } = {}
): Promise<PluginRuntime> {
  const runtime = new PluginRuntime(
    options.silentLogger
      ? () => ({ info: () => {}, warn: () => {}, error: () => {} })
      : undefined
  );

  const catalog = createBuiltinCatalog(async () => {
    await runtime.shutdown();
  });

  const registrations: PluginRegistration[] = [];
  for (const entry of appConfig.plugins) {
    if (entry.enabled === false) {
      continue;
    }
    if ((entry.id === "cli" || entry.id === "cli-tui") && options.includeCli === false) {
      continue;
    }
    if (entry.modulePath !== undefined) {
      const modUrl = pathToFileURL(resolve(process.cwd(), entry.modulePath)).href;
      const mod = (await import(modUrl)) as Record<string, unknown>;
      registrations.push({
        plugin: adaptPluginModule(mod, entry.id),
        config: entry.config
      });
      continue;
    }

    const factory = catalog.get(entry.id);
    if (!factory) {
      throw new Error(`未知插件 '${entry.id}'`);
    }
    registrations.push({
      plugin: factory(),
      config: entry.config
    });
  }

  await runtime.startAll(registrations);
  return runtime;
}

export async function runBootstrap(defaultConfigPath?: string): Promise<void> {
  const args = process.argv.slice(2);
  const configIdx = args.indexOf("--config");
  const configPath =
    configIdx !== -1 && args[configIdx + 1]
      ? resolve(args[configIdx + 1]!)
      : defaultConfigPath ?? resolve(process.cwd(), "configs/mock-readonly.json");

  const rawText = await readFile(configPath, "utf-8");
  const appConfig = validateAppConfig(JSON.parse(rawText));
  const runtime = await startFromAppConfig(appConfig, { includeCli: true });

  const hasCliTui = appConfig.plugins.some((p) => p.id === "cli-tui" && p.enabled !== false);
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
