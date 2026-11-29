/**
 * LinCode - 内存会话插件 (session-memory)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SessionServiceKey } from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";

export interface MemorySessionConfig {
  systemPrompt: string;
}

export function createMemorySessionPlugin(): PluginDefinition<MemorySessionConfig> {
  return {
    id: "session-memory",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SessionServiceKey],

    validateConfig(raw: unknown): MemorySessionConfig {
      if (typeof raw === "object" && raw !== null && "systemPrompt" in raw) {
        const sp = (raw as { systemPrompt: unknown }).systemPrompt;
        if (typeof sp === "string") {
          return { systemPrompt: sp };
        }
      }
      return { systemPrompt: "你是 LinCode 本地编程助手。" };
    },

    activate(ctx, config) {
      const messages: ChatMessage[] =
        config.systemPrompt.trim() !== ""
          ? [{ role: "system", content: config.systemPrompt }]
          : [];

      ctx.provide(SessionServiceKey, {
        getHistory() {
          return messages;
        },
        append(message: ChatMessage) {
          messages.push(message);
        },
        clear() {
          messages.length = 0;
        }
      });
    }
  };
}
