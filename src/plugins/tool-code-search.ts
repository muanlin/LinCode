/**
 * LinCode - 只读代码检索工具插件 (tool-code-search: glob / grep)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { createGlobTool, createGrepTool } from "../tools/code-search.ts";

export interface CodeSearchPluginConfig {
  rootDir: string;
  workspaceStateDir?: string | undefined;
}

export function createCodeSearchToolPlugin(): PluginDefinition<CodeSearchPluginConfig> {
  return {
    id: "tool-code-search",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): CodeSearchPluginConfig {
      if (typeof raw === "object" && raw !== null) {
        const record = raw as Record<string, unknown>;
        const rootDir =
          typeof record["rootDir"] === "string" && record["rootDir"].trim() !== ""
            ? record["rootDir"]
            : process.cwd();
        const workspaceStateDir =
          typeof record["workspaceStateDir"] === "string" && record["workspaceStateDir"].trim() !== ""
            ? record["workspaceStateDir"].trim()
            : undefined;
        return { rootDir, workspaceStateDir };
      }
      return { rootDir: process.cwd() };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(registry.register(createGlobTool(config)));
      ctx.onDispose(registry.register(createGrepTool(config)));
    }
  };
}
