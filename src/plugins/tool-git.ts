/**
 * LinCode - 原生 Git 工作流插件 (tool-git)
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { CommandRegistryKey, ToolRegistryKey } from "../contracts/services.ts";
import {
  createGitBlameTool,
  createGitBranchTool,
  createGitCommitTool,
  createGitDiffTool,
  createGitLogTool,
  createGitStashTool,
  createGitStatusTool,
  createGitWorktreeTool
} from "../tools/git-tools.ts";

export interface GitToolPluginConfig {
  readonly rootDir: string;
  readonly maxOutputChars?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export function createGitToolPlugin(workspaceDir?: string): PluginDefinition<GitToolPluginConfig> {
  return definePlugin({
    id: "tool-git",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Git 工作流",
    description: "安全只读查询（状态、Diff、历史、归属、分支）与受控提交、暂存及工作树管理。",
    category: "tools",
    requires: [ToolRegistryKey],
    optionalRequires: [CommandRegistryKey],

    validateConfig(raw: unknown): GitToolPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"].trim()
          : (workspaceDir ?? process.cwd());
      const maxOutputChars =
        typeof r["maxOutputChars"] === "number" && Number.isInteger(r["maxOutputChars"]) && r["maxOutputChars"] > 0
          ? r["maxOutputChars"]
          : undefined;
      const timeoutMs =
        typeof r["timeoutMs"] === "number" && Number.isInteger(r["timeoutMs"]) && r["timeoutMs"] > 0
          ? r["timeoutMs"]
          : undefined;
      return { rootDir, maxOutputChars, timeoutMs };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const statusTool = createGitStatusTool(config);
      const diffTool = createGitDiffTool(config);
      const logTool = createGitLogTool(config);
      for (const tool of [
        statusTool,
        diffTool,
        logTool,
        createGitBlameTool(config),
        createGitBranchTool(config),
        createGitCommitTool(config),
        createGitStashTool(config),
        createGitWorktreeTool(config)
      ]) {
        ctx.onDispose(registry.register(tool));
      }

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/git",
            description: "快速查看 Git 仓库状态、最近提交或差异",
            usage: "/git [status|log|diff]",
            async execute({ args, io }) {
              const sub = (args[0] ?? "status").toLowerCase();
              try {
                if (sub === "log") {
                  io.raw(await logTool.execute({ limit: 15 }, ctx.signal));
                } else if (sub === "diff") {
                  io.raw(await diffTool.execute({ statOnly: true }, ctx.signal));
                } else {
                  io.raw(await statusTool.execute({}, ctx.signal));
                }
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
            }
          })
        );
      }
    }
  });
}
