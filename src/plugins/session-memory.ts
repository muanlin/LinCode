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
      const sessions = new Map<string, ChatMessage[]>();
      let currentSessionId = "default";
      const initialMessages: ChatMessage[] =
        config.systemPrompt.trim() !== ""
          ? [{ role: "system", content: config.systemPrompt }]
          : [];
      sessions.set(currentSessionId, initialMessages);

      ctx.provide(SessionServiceKey, {
        getHistory() {
          return sessions.get(currentSessionId)!;
        },
        append(message: ChatMessage) {
          sessions.get(currentSessionId)!.push(message);
        },
        clear() {
          sessions.get(currentSessionId)!.length = 0;
        },
        getSessionId() {
          return currentSessionId;
        },
        async switchSession(targetSessionId: string) {
          if (!/^[a-zA-Z0-9_-]+$/.test(targetSessionId)) {
            throw new Error(`非法的 sessionId '${targetSessionId}'，仅允许字母、数字、下划线与连字符`);
          }
          const created = !sessions.has(targetSessionId);
          if (created) {
            const nextMessages: ChatMessage[] =
              config.systemPrompt.trim() !== ""
                ? [{ role: "system", content: config.systemPrompt }]
                : [];
            sessions.set(targetSessionId, nextMessages);
          }
          currentSessionId = targetSessionId;
          return {
            sessionId: currentSessionId,
            messages: [...sessions.get(currentSessionId)!],
            created
          };
        }
      });
    }
  };
}
