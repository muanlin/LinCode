/**
 * LinCode - 局部精确编辑工具插件 (tool-files-edit)
 */

import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { LspDiagnosticsServiceKey, TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { createEditFileTool } from "../tools/files-edit.ts";
import { parsePostEditDiagnosticsMode, type PostEditDiagnosticsMode } from "../tools/post-edit-diagnostics.ts";

export interface FilesEditPluginConfig {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  postEditDiagnostics?: PostEditDiagnosticsMode | undefined;
}

export function createFilesEditToolPlugin(): PluginDefinition<FilesEditPluginConfig> {
  return {
    id: "tool-files-edit",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey, LspDiagnosticsServiceKey],

    validateConfig(raw: unknown): FilesEditPluginConfig {
      if (typeof raw === "object" && raw !== null) {
        const r = raw as Record<string, unknown>;
        const postEditDiagnostics = parsePostEditDiagnosticsMode(r["postEditDiagnostics"]);
        const rootDir = typeof r["rootDir"] === "string" && r["rootDir"].trim() !== "" ? r["rootDir"] : process.cwd();
        const stateName = typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined;
        return {
          rootDir,
          workspaceStateDir: normalizeWorkspaceStateDir(stateName),
          postEditDiagnostics
        };
      }
      return { rootDir: process.cwd(), postEditDiagnostics: "lsp-only" };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const lspDiagnostics = ctx.getOptional(LspDiagnosticsServiceKey);
      ctx.onDispose(
        registry.register(
          createEditFileTool({
            rootDir: config.rootDir,
            workspaceStateDir: config.workspaceStateDir,
            lspDiagnostics,
            postEditDiagnostics: config.postEditDiagnostics,
            onFileEdited: taskPlan ? (change) => taskPlan.recordFileChange(change) : undefined
          })
        )
      );
    }
  };
}
