/**
 * LinCode - 内置插件组合目录 (Builtin Plugin Catalog)
 *
 * 作为组合根的唯一内置插件工厂注册表，统一供 bootstrap 与离线评测装配使用，
 * 避免业务模块或评测 Harness 直接散落导入 `src/plugins/*` 具体实现。
 */

import type { PluginDefinition } from "./contracts/plugin.ts";
import { createMockModelPlugin } from "./plugins/model-mock.ts";
import { createOpenAIModelPlugin } from "./plugins/model-openai.ts";
import { createAnthropicModelPlugin } from "./plugins/model-anthropic.ts";
import {
  createBailianModelPlugin,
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
import { createWebToolsPlugin } from "./plugins/tool-web.ts";
import { createShellToolPlugin } from "./plugins/tool-shell.ts";
import { createQuestionToolPlugin } from "./plugins/tool-question.ts";
import { createDocumentToolPlugin } from "./plugins/tool-document.ts";
import { createLocalSandboxPlugin } from "./plugins/sandbox-local.ts";
import { createDockerSandboxPlugin } from "./plugins/sandbox-docker.ts";
import { createRemoteSandboxPlugin } from "./plugins/sandbox-remote.ts";
import { createNativeCToolPlugin } from "./plugins/tool-native-c.ts";
import { createPluginBuilderPlugin } from "./plugins/plugin-builder.ts";
import {
  createPluginManagerPlugin,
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
import { createAgentInstructionRegistryPlugin } from "./plugins/agent-instructions.ts";
import { createLoopGuardPlugin } from "./plugins/loop-guard.ts";
import { createNestedRulesPlugin } from "./plugins/context-nested-rules.ts";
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
import { createUpdaterPlugin } from "./plugins/updater.ts";

/**
 * 构建内置插件 ID -> 工厂函数映射表。
 */
export function createBuiltinCatalog(
  onCliExit?: () => Promise<void>,
  pluginManagerController?: PluginManagerController,
  workspace?: { workspaceDir: string; workspaceStateDir: string }
): Map<string, () => PluginDefinition<unknown>> {
  const catalog = new Map<string, () => PluginDefinition<unknown>>();
  catalog.set("model-mock", () => createMockModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-openai", () => createOpenAIModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-anthropic", () => createAnthropicModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-deepseek", () => createDeepSeekModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-bailian", () => createBailianModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-glm", () => createGlmModelPlugin() as PluginDefinition<unknown>);
  catalog.set("model-xfyun", () => createXfyunModelPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-readonly", () => createReadOnlyPolicyPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-local", () => createLocalPolicyPlugin(workspace?.workspaceDir));
  catalog.set("policy-mode", () => createModePolicyPlugin({ trustToolMetadata: false }) as PluginDefinition<unknown>);
  catalog.set("approval-deny", () => createDenyApprovalPlugin());
  catalog.set("approval-tui", () => createTuiApprovalPlugin());
  catalog.set("tools", () => createToolsPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-calculator", () => createCalculatorToolPlugin());
  catalog.set("tool-files-read", () => createFilesReadToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-edit", () => createFilesEditToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-write", () => createFilesWriteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-delete", () => createFilesDeleteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-code-search", () => createCodeSearchToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-web", () => createWebToolsPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-shell", () => createShellToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-question", () => createQuestionToolPlugin());
  catalog.set("tool-document", () => createDocumentToolPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-local", () => createLocalSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-docker", () => createDockerSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-remote", () => createRemoteSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-native-c", () => createNativeCToolPlugin() as PluginDefinition<unknown>);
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
  catalog.set("agent-instructions", () => createAgentInstructionRegistryPlugin());
  catalog.set("loop-guard", () => createLoopGuardPlugin() as PluginDefinition<unknown>);
  catalog.set("context-nested-rules", () => createNestedRulesPlugin(workspace?.workspaceDir) as PluginDefinition<unknown>);
  catalog.set("hooks", () => createHooksPlugin() as PluginDefinition<unknown>);
  catalog.set("mcp-client", () => createMcpClientPlugin() as PluginDefinition<unknown>);
  catalog.set("cli", () => createCliPlugin({ onExit: onCliExit, ...workspace }));
  catalog.set("dialog-selector", () => createDialogSelectorPlugin() as PluginDefinition<unknown>);
  catalog.set("model-switcher", () => createModelSwitcherPlugin() as PluginDefinition<unknown>);
  catalog.set("trajectory", () => createTrajectoryPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent", () => createSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent-external", () => createExternalSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("rag-basic", () => createRagBasicPlugin() as PluginDefinition<unknown>);
  catalog.set("updater", () => createUpdaterPlugin() as PluginDefinition<unknown>);
  catalog.set("cli-tui", () => createCliTuiPlugin({ onExit: onCliExit, ...workspace }));
  // Web UI 仅在配置显式装配时启动；includeCli === false 只过滤 cli/cli-tui，
  // 不影响显式配置的 web-ui（无头/测试场景可与 Web 控制面共存）
  catalog.set("web-ui", () => createWebUiPlugin() as PluginDefinition<unknown>);
  return catalog;
}
