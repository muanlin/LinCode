/**
 * LinCode - L1 本地隔离沙箱插件 (sandbox-local)
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { SandboxServiceKey } from "../contracts/services.ts";
import { createLocalSandboxService } from "../tools/sandbox-local.ts";

export interface LocalSandboxPluginConfig {
  rootDir: string;
  extraEnvKeys?: readonly string[] | undefined;
  networkEnabled?: boolean | undefined;
}

export function createLocalSandboxPlugin(): PluginDefinition<LocalSandboxPluginConfig> {
  return definePlugin({
    id: "sandbox-local",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "本地执行沙箱",
    description: "提供受工作区边界与环境变量过滤保护的本地命令沙箱。",
    category: "core",
    provides: [SandboxServiceKey],

    validateConfig(raw: unknown): LocalSandboxPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      return {
        rootDir,
        extraEnvKeys: Array.isArray(r["extraEnvKeys"])
          ? r["extraEnvKeys"].filter((item): item is string => typeof item === "string")
          : undefined,
        networkEnabled: typeof r["networkEnabled"] === "boolean" ? r["networkEnabled"] : undefined
      };
    },

    activate(ctx, config) {
      ctx.provide(
        SandboxServiceKey,
        createLocalSandboxService({
          rootDir: config.rootDir,
          extraEnvKeys: config.extraEnvKeys,
          networkEnabled: config.networkEnabled
        })
      );
    }
  });
}
