/**
 * LinCode - 内置插件组合目录 (Builtin Plugin Catalog)
 *
 * 作为组合根的唯一内置插件工厂注册表，统一供 bootstrap 与离线评测装配使用，
 * 避免业务模块或评测 Harness 直接散落导入 `src/plugins/*` 具体实现。
 */

import type { PluginDefinition } from "./contracts/plugin.ts";
import { createMockModelPlugin } from "./plugins/model-mock.ts";
import { createModelManagerPlugin } from "./plugins/model-manager/index.ts";
import { createReadOnlyPolicyPlugin } from "./plugins/policy-readonly.ts";
import { createLocalPolicyPlugin } from "./plugins/policy-local.ts";
import { createModePolicyPlugin } from "./plugins/policy-mode.ts";
import { createDenyApprovalPlugin } from "./plugins/approval-deny.ts";
import { createTuiApprovalPlugin } from "./plugins/approval-tui.ts";
import { createToolsPlugin } from "./plugins/tools.ts";
import {
  createCodeSearchToolPlugin,
  createDocumentToolPlugin,
  createFilesDeleteToolPlugin,
  createFilesEditToolPlugin,
  createFilesReadToolPlugin,
  createFilesWriteToolPlugin,
  createLspToolPlugin,
  createQuestionToolPlugin,
  createShellToolPlugin,
  createWebToolsPlugin
} from "./plugins/builtin-tools.ts";
import { createLocalSandboxPlugin } from "./plugins/sandbox-local.ts";
import { createPluginManagerPlugin, type PluginManagerController } from "./plugins/plugin-manager.ts";
import { createMemorySessionPlugin } from "./plugins/session-memory.ts";
import { createJsonlSessionPlugin } from "./plugins/storage-jsonl.ts";
import { createCommandsPlugin } from "./plugins/commands.ts";
import { createModeManagerPlugin } from "./plugins/mode-manager.ts";
import { createTaskPlanPlugin } from "./plugins/task-plan.ts";
import { createSessionManagerPlugin } from "./plugins/session-manager/index.ts";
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
import { createTrajectoryPlugin } from "./plugins/trajectory.ts";
import { createSubagentPlugin } from "./plugins/subagent.ts";
import { createExternalSubagentPlugin } from "./plugins/subagent-external.ts";
import { createUpdaterPlugin } from "./plugins/updater.ts";
import { createTaskClarifierPlugin } from "./plugins/task-clarifier/index.ts";
import { createAgentTeamsPlugin } from "./plugins/agent-teams/index.ts";
import { createGitToolPlugin } from "./plugins/tool-git.ts";
import { createGitHubToolPlugin } from "./plugins/tool-github.ts";
import { createAgentSkillsPlugin } from "./plugins/agent-skills.ts";
import { createAgentMemoryPlugin } from "./plugins/agent-memory.ts";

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
  catalog.set("model-manager", () => createModelManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-readonly", () => createReadOnlyPolicyPlugin() as PluginDefinition<unknown>);
  catalog.set("policy-local", () => createLocalPolicyPlugin(workspace?.workspaceDir));
  catalog.set("policy-mode", () => createModePolicyPlugin() as PluginDefinition<unknown>);
  catalog.set("approval-deny", () => createDenyApprovalPlugin());
  catalog.set("approval-tui", () => createTuiApprovalPlugin());
  catalog.set("tools", () => createToolsPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-read", () => createFilesReadToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-edit", () => createFilesEditToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-write", () => createFilesWriteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-files-delete", () => createFilesDeleteToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-code-search", () => createCodeSearchToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-lsp", () => createLspToolPlugin(workspace?.workspaceDir) as PluginDefinition<unknown>);
  catalog.set("tool-git", () => createGitToolPlugin(workspace?.workspaceDir) as PluginDefinition<unknown>);
  catalog.set("tool-github", () => createGitHubToolPlugin() as PluginDefinition<unknown>);
  catalog.set("agent-skills", () => createAgentSkillsPlugin(workspace?.workspaceDir) as PluginDefinition<unknown>);
  catalog.set("agent-memory", () => createAgentMemoryPlugin(workspace?.workspaceDir) as PluginDefinition<unknown>);
  catalog.set("tool-web", () => createWebToolsPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-shell", () => createShellToolPlugin() as PluginDefinition<unknown>);
  catalog.set("tool-question", () => createQuestionToolPlugin());
  catalog.set("tool-document", () => createDocumentToolPlugin() as PluginDefinition<unknown>);
  catalog.set("sandbox-local", () => createLocalSandboxPlugin() as PluginDefinition<unknown>);
  catalog.set(
    "plugin-manager",
    () =>
      createPluginManagerPlugin({ controller: pluginManagerController }) as PluginDefinition<unknown>
  );
  catalog.set("session-memory", () => createMemorySessionPlugin() as PluginDefinition<unknown>);
  catalog.set("storage-jsonl", () => createJsonlSessionPlugin() as PluginDefinition<unknown>);
  catalog.set("commands", () => createCommandsPlugin());
  catalog.set("mode-manager", () => createModeManagerPlugin() as PluginDefinition<unknown>);
  catalog.set("task-plan", () => createTaskPlanPlugin(workspace?.workspaceDir));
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
  catalog.set("trajectory", () => createTrajectoryPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent", () => createSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("subagent-external", () => createExternalSubagentPlugin() as PluginDefinition<unknown>);
  catalog.set("task-clarifier", () => createTaskClarifierPlugin() as PluginDefinition<unknown>);
  catalog.set("agent-teams", () => createAgentTeamsPlugin() as PluginDefinition<unknown>);
  catalog.set("updater", () => createUpdaterPlugin() as PluginDefinition<unknown>);
  catalog.set("cli-tui", () => createCliTuiPlugin({ onExit: onCliExit, ...workspace }));
  // Web UI 仅在配置显式装配时启动；includeCli === false 只过滤 cli/cli-tui，
  // 不影响显式配置的 web-ui（无头/测试场景可与 Web 控制面共存）
  catalog.set("web-ui", () => createWebUiPlugin() as PluginDefinition<unknown>);
  return catalog;
}
