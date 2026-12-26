import { addAbortListener } from "node:events";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { AgentInstructionRegistryKey, type AgentInstructionContributor } from "../contracts/services.ts";

export function createAgentInstructionRegistryPlugin(): PluginDefinition {
  return {
    id: "agent-instructions",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [AgentInstructionRegistryKey],
    activate(ctx) {
      const contributors = new Map<string, AgentInstructionContributor>();
      ctx.onDispose(() => contributors.clear());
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
    }
  };
}
