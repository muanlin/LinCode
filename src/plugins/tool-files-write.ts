/**
 * LinCode - 受控文件写入工具插件 (tool-files-write)
 */

import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createDirectoryTool, createTransferFileTool, createWriteFileTool, type FilesWriteOptions } from "../tools/files-write.ts";

export interface FilesWritePluginConfig {
  rootDir: string;
  workspaceStateDir?: string | undefined;
}

export function createFilesWriteToolPlugin(): PluginDefinition<FilesWritePluginConfig> {
  return {
    id: "tool-files-write",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey],

    validateConfig(raw: unknown): FilesWritePluginConfig {
      if (typeof raw === "object" && raw !== null && "rootDir" in raw) {
        const rootDir = (raw as { rootDir: unknown }).rootDir;
        if (typeof rootDir === "string" && rootDir.trim() !== "") {
          const stateName = "workspaceStateDir" in raw ? raw.workspaceStateDir : undefined;
          return { rootDir, workspaceStateDir: normalizeWorkspaceStateDir(typeof stateName === "string" ? stateName : undefined) };
        }
      }
      return { rootDir: process.cwd() };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const options: FilesWriteOptions = {
        ...config,
        onFileWritten: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
      };
      ctx.onDispose(registry.register(createWriteFileTool(options)));
      ctx.onDispose(registry.register(createDirectoryTool(options)));
      ctx.onDispose(registry.register(createTransferFileTool("copy_file", options)));
      ctx.onDispose(registry.register(createTransferFileTool("move_file", options)));
    }
  };
}
