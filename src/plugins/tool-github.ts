/**
 * LinCode - GitHub 协作工具插件 (tool-github)
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { createGitHubTools } from "../tools/github-tools.ts";

export interface GitHubToolPluginConfig {
  readonly apiBaseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputChars?: number | undefined;
}

export function createGitHubToolPlugin(): PluginDefinition<GitHubToolPluginConfig> {
  return definePlugin({
    id: "tool-github",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "GitHub 协作",
    description: "检索开源仓库与代码、读取/创建 Issue 与 PR、读取远端文件及发表评论。",
    category: "tools",
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): GitHubToolPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const apiBaseUrl =
        typeof r["apiBaseUrl"] === "string" && r["apiBaseUrl"].trim() !== ""
          ? r["apiBaseUrl"].trim()
          : undefined;
      if (apiBaseUrl) {
        const parsed = new URL(apiBaseUrl);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error(`tool-github.apiBaseUrl 仅支持 http/https 协议`);
        }
      }
      const timeoutMs =
        typeof r["timeoutMs"] === "number" && Number.isInteger(r["timeoutMs"]) && r["timeoutMs"] > 0
          ? r["timeoutMs"]
          : undefined;
      const maxOutputChars =
        typeof r["maxOutputChars"] === "number" && Number.isInteger(r["maxOutputChars"]) && r["maxOutputChars"] > 0
          ? r["maxOutputChars"]
          : undefined;
      return { apiBaseUrl, timeoutMs, maxOutputChars };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      for (const tool of createGitHubTools(config)) {
        ctx.onDispose(registry.register(tool));
      }
    }
  });
}
