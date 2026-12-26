/**
 * LinCode - 受控文件写入工具插件 (tool-files-write)
 */

import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { LspDiagnosticsServiceKey, TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createDirectoryTool, createTransferFileTool, createWriteFileTool, type FilesWriteOptions } from "../tools/files-write.ts";
import { parsePostEditDiagnosticsMode, type PostEditDiagnosticsMode } from "../tools/post-edit-diagnostics.ts";

const WRITE_TOOLS = ["write_file", "create_directory", "copy_file", "move_file"];

export interface FilesWritePluginConfig {
  enabledTools?: string[] | undefined;
  rootDir: string;
  workspaceStateDir?: string | undefined;
  postEditDiagnostics?: PostEditDiagnosticsMode | undefined;
}

export function createFilesWriteToolPlugin(): PluginDefinition<FilesWritePluginConfig> {
  return {
    id: "tool-files-write",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey, LspDiagnosticsServiceKey],

    validateConfig(raw: unknown): FilesWritePluginConfig {
      const input = typeof raw === "object" && raw !== null ? raw as Record<string, unknown> : {};
      const enabledTools = input.enabledTools;
      if (enabledTools !== undefined && (!Array.isArray(enabledTools) ||
          enabledTools.some((name) => !WRITE_TOOLS.includes(name)) || new Set(enabledTools).size !== enabledTools.length)) {
        throw new Error("tool-files-write.enabledTools 必须是不重复的内置写工具名数组");
      }
      return {
        rootDir: typeof input.rootDir === "string" && input.rootDir.trim() ? input.rootDir : process.cwd(),
        workspaceStateDir: normalizeWorkspaceStateDir(typeof input.workspaceStateDir === "string" ? input.workspaceStateDir : undefined),
        postEditDiagnostics: parsePostEditDiagnosticsMode(input.postEditDiagnostics),
        enabledTools
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const lspDiagnostics = ctx.getOptional(LspDiagnosticsServiceKey);
      const options: FilesWriteOptions = {
        ...config,
        lspDiagnostics,
        onFileWritten: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
      };
      const tools = [
        createWriteFileTool(options), createDirectoryTool(options),
        createTransferFileTool("copy_file", options), createTransferFileTool("move_file", options)
      ];
      for (const tool of tools) {
        if (!config.enabledTools || config.enabledTools.includes(tool.name)) ctx.onDispose(registry.register(tool));
      }
    }
  };
}
