import { addAbortListener } from "node:events";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  AgentTurnMiddlewareRegistryKey,
  type AgentInstructionContributor,
  type AgentTurnMiddleware,
  type AgentTurnMiddlewareResult
} from "../contracts/services.ts";

export function createAgentInstructionRegistryPlugin(): PluginDefinition {
  return definePlugin({
    id: "agent-instructions",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "动态指令注入",
    description: "按阶段与预算向模型动态注入系统指令，并提供回合输入中间件注册。",
    category: "core",
    provides: [AgentInstructionRegistryKey, AgentTurnMiddlewareRegistryKey],
    activate(ctx) {
      const contributors = new Map<string, AgentInstructionContributor>();
      const middlewares = new Map<string, AgentTurnMiddleware>();
      ctx.onDispose(() => {
        contributors.clear();
        middlewares.clear();
      });
      ctx.provide(AgentInstructionRegistryKey, {
        register(contributor) {
          if (!contributor.id.trim() || contributors.has(contributor.id)) {
            throw new Error(`无效或重复的指令贡献者 ID '${contributor.id}'`);
          }
          contributors.set(contributor.id, contributor);
          return () => {
            if (contributors.get(contributor.id) === contributor) contributors.delete(contributor.id);
          };
        },
        async collect(input, maxChars) {
          const texts: string[] = [];
          const signal = input.signal ? AbortSignal.any([input.signal, ctx.signal]) : ctx.signal;
          if (signal.aborted || maxChars <= 0 || contributors.size === 0) return texts;
          let remaining = maxChars;
          let listener: ReturnType<typeof addAbortListener> | undefined;
          const cancelled = new Promise<undefined>((settle) => {
            listener = addAbortListener(signal, () => settle(undefined));
          });
          try {
            for (const contributor of [...contributors.values()]) {
              if (signal.aborted || remaining <= 0) break;
              if (contributors.get(contributor.id) !== contributor) continue;
              if (input.placement !== undefined && (contributor.placement ?? "ephemeral") !== input.placement) {
                continue;
              }
              try {
                const result = await Promise.race([contributor.contribute({ ...input, signal }), cancelled]);
                if (!Array.isArray(result) || signal.aborted || contributors.get(contributor.id) !== contributor) continue;
                for (const text of result) {
                  if (typeof text !== "string") continue;
                  const value = text.trim().slice(0, remaining);
                  if (!value) continue;
                  texts.push(value);
                  remaining -= value.length + 4;
                  if (remaining <= 0) break;
                }
              } catch (err: unknown) {
                if (!signal.aborted) ctx.logger.warn(`指令贡献者 '${contributor.id}' 失败: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            return texts;
          } finally {
            listener?.[Symbol.dispose]();
          }
        }
      });
      ctx.provide(AgentTurnMiddlewareRegistryKey, {
        register(middleware) {
          if (!middleware.id.trim() || middlewares.has(middleware.id)) {
            throw new Error(`无效或重复的回合输入中间件 ID '${middleware.id}'`);
          }
          middlewares.set(middleware.id, middleware);
          return () => {
            if (middlewares.get(middleware.id) === middleware) middlewares.delete(middleware.id);
          };
        },
        async runBeforeTurn(input): Promise<AgentTurnMiddlewareResult> {
          const signal = AbortSignal.any([input.signal, ctx.signal]);
          if (middlewares.size === 0) return {};
          if (signal.aborted) return { cancel: true, reason: "用户已取消" };
          const ordered = [...middlewares.values()].sort(
            (a, b) => (a.priority ?? 100) - (b.priority ?? 100)
          );
          let currentInput = input.userInput;
          let listener: ReturnType<typeof addAbortListener> | undefined;
          const cancelled = new Promise<AgentTurnMiddlewareResult>((settle) => {
            listener = addAbortListener(signal, () => settle({ cancel: true, reason: "用户已取消" }));
          });
          try {
            for (const mw of ordered) {
              if (signal.aborted) return { cancel: true, reason: "用户已取消" };
              if (middlewares.get(mw.id) !== mw) continue;
              try {
                const outcome = await Promise.race([
                  mw.beforeTurn({ ...input, userInput: currentInput, signal }),
                  cancelled
                ]);
                if (signal.aborted || outcome?.cancel === true) {
                  return {
                    cancel: true,
                    ...(outcome?.reply !== undefined ? { reply: outcome.reply } : {}),
                    reason: outcome?.reason ?? "用户已取消"
                  };
                }
                if (typeof outcome?.userInput === "string" && outcome.userInput.trim() !== "") {
                  currentInput = outcome.userInput;
                }
              } catch (err: unknown) {
                if (signal.aborted) return { cancel: true, reason: "用户已取消" };
                ctx.logger.warn(`回合输入中间件 '${mw.id}' 失败: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            return currentInput !== input.userInput ? { userInput: currentInput } : {};
          } finally {
            listener?.[Symbol.dispose]();
          }
        }
      });
    }
  });
}
