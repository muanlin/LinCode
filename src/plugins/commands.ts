/**
 * LinCode - 官方斜杠命令注册表插件 (commands)
 *
 * 与 tools 插件提供 ToolRegistryKey 对称，为各插件（如 session-manager、外部 DSH 插件）
 * 提供统一的斜杠命令注册与分发中心。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  type CommandRegistry,
  type SlashCommandDefinition,
  type SlashCommandIo
} from "../contracts/services.ts";

function normalizeCommandName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function createCommandsPlugin(): PluginDefinition {
  return {
    id: "commands",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CommandRegistryKey],

    activate(ctx) {
      const primary = new Map<string, SlashCommandDefinition>();
      const aliasToPrimary = new Map<string, string>();

      const registry: CommandRegistry = {
        register(command: SlashCommandDefinition): Disposer {
          const normName = normalizeCommandName(command.name);
          if (normName === "/") {
            throw new Error("斜杠命令名称不能为空");
          }
          if (primary.has(normName) || aliasToPrimary.has(normName)) {
            throw new Error(`斜杠命令 '${normName}' 已被注册`);
          }

          const normAliases = (command.aliases ?? []).map(normalizeCommandName);
          for (const alias of normAliases) {
            if (primary.has(alias) || aliasToPrimary.has(alias) || alias === normName) {
              throw new Error(`斜杠命令别名 '${alias}' 与已有命令冲突`);
            }
          }

          const stored: SlashCommandDefinition = {
            ...command,
            name: normName,
            aliases: normAliases
          };
          primary.set(normName, stored);
          for (const alias of normAliases) {
            aliasToPrimary.set(alias, normName);
          }

          return () => {
            if (primary.get(normName) === stored) {
              primary.delete(normName);
              for (const alias of normAliases) {
                if (aliasToPrimary.get(alias) === normName) {
                  aliasToPrimary.delete(alias);
                }
              }
            }
          };
        },

        list(): SlashCommandDefinition[] {
          return Array.from(primary.values());
        },

        get(name: string): SlashCommandDefinition | undefined {
          const norm = normalizeCommandName(name);
          const target = primary.get(norm);
          if (target) {
            return target;
          }
          const resolved = aliasToPrimary.get(norm);
          return resolved ? primary.get(resolved) : undefined;
        },

        async execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean> {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("/")) {
            return false;
          }
          const spaceIdx = trimmed.search(/\s/);
          const cmdName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
          const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
          const args = rawArgs === "" ? [] : rawArgs.split(/\s+/);

          const cmd = registry.get(cmdName);
          if (!cmd) {
            return false;
          }

          await cmd.execute({ args, rawArgs, cwd, io });
          return true;
        }
      };

      ctx.provide(CommandRegistryKey, registry);
    }
  };
}
