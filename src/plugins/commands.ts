/**
 * LinCode - 命令管理器插件 (commands / CommandManager)
 *
 * 统一负责全部斜杠命令的注册、发现检索（支持主名、别名与描述匹配）、
 * 规范化分发执行以及跨端控制动作（none / clear / exit）返回，
 * 配合 PluginScope 与 ctx.onDispose 实现动态/外部插件命令的自动注册与卸载清理。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  type CommandExecutionResult,
  type CommandRegistry,
  type SlashCommandDefinition,
  type SlashCommandIo,
  type SlashCommandOutcomeAction
} from "../contracts/services.ts";
import { formatDoctorReportLines, runDoctorDiagnostics } from "../diagnostics/doctor.ts";

function normalizeCommandName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

function scoreCommandMatch(cmd: SlashCommandDefinition, rawQuery: string): number {
  const q = rawQuery.trim().toLowerCase();
  if (q === "" || q === "/") {
    return 1;
  }
  const normalizedQ = q.startsWith("/") ? q : `/${q}`;
  const bareQ = normalizedQ.slice(1);

  if (cmd.name === normalizedQ) {
    return 100;
  }
  if ((cmd.aliases ?? []).some((a) => a === normalizedQ)) {
    return 90;
  }
  if (cmd.name.startsWith(normalizedQ)) {
    return 80;
  }
  if ((cmd.aliases ?? []).some((a) => a.startsWith(normalizedQ))) {
    return 70;
  }
  if (cmd.name.includes(bareQ)) {
    return 50;
  }
  if ((cmd.aliases ?? []).some((a) => a.includes(bareQ))) {
    return 40;
  }
  if (cmd.description.toLowerCase().includes(bareQ)) {
    return 20;
  }
  return 0;
}

export function createCommandsPlugin(): PluginDefinition {
  return {
    id: "commands",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [CommandRegistryKey],
    optionalRequires: [DialogServiceKey],

    activate(ctx) {
      const dialog = ctx.getOptional(DialogServiceKey);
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

        search(query: string): SlashCommandDefinition[] {
          const q = query.trim();
          if (q === "" || q === "/") {
            return Array.from(primary.values());
          }
          const scored: Array<{ cmd: SlashCommandDefinition; score: number }> = [];
          for (const cmd of primary.values()) {
            const score = scoreCommandMatch(cmd, q);
            if (score > 0) {
              scored.push({ cmd, score });
            }
          }
          scored.sort((a, b) => b.score - a.score || a.cmd.name.localeCompare(b.cmd.name));
          return scored.map((item) => item.cmd);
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

        async executeWithResult(
          rawLine: string,
          cwd: string,
          io: SlashCommandIo
        ): Promise<CommandExecutionResult> {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("/")) {
            return { handled: false, action: "none" };
          }
          const spaceIdx = trimmed.search(/\s/);
          const cmdName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
          const rawArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
          const args = rawArgs === "" ? [] : rawArgs.split(/\s+/);

          const cmd = registry.get(cmdName);
          if (!cmd) {
            return { handled: false, action: "none" };
          }

          const outcome = await cmd.execute({ args, rawArgs, cwd, io });
          const action: SlashCommandOutcomeAction =
            outcome === "exit" || outcome === "clear" ? outcome : "none";
          return { handled: true, action };
        },

        async execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean> {
          const res = await registry.executeWithResult(rawLine, cwd, io);
          return res.handled;
        }
      };

      ctx.provide(CommandRegistryKey, registry);

      ctx.onDispose(
        registry.register({
          name: "/doctor",
          description: "执行环境、API Key 与工作区配置安全自检",
          usage: "/doctor",
          execute: async ({ cwd, io }) => {
            const report = await runDoctorDiagnostics({ workspaceDir: cwd });
            const lines = formatDoctorReportLines(report);
            if (dialog) {
              dialog.openModal({
                title: "环境与配置自检 (/doctor)",
                subtitle: report.ok ? "关键运行条件正常" : "存在配置或环境告警，请核查以下条目",
                size: "medium",
                lines,
                footerHint: "↑/↓ 滚动 · Esc 关闭"
              });
              return;
            }
            for (const line of lines) {
              io.raw(line);
            }
          }
        })
      );
    }
  };
}
