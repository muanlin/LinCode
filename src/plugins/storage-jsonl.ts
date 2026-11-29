/**
 * LinCode - JSONL 持久化会话插件 (storage-jsonl)
 *
 * 与 session-memory 提供完全相同的 SessionServiceKey，可无缝替换。
 */

import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { SessionServiceKey } from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";
import { JsonlSessionStore } from "../storage/jsonl-store.ts";

export interface JsonlSessionConfig {
  dir: string;
  sessionId: string;
  systemPrompt: string;
}

export function createJsonlSessionPlugin(): PluginDefinition<JsonlSessionConfig> {
  return {
    id: "storage-jsonl",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SessionServiceKey],

    validateConfig(raw: unknown): JsonlSessionConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const dir =
        typeof r["dir"] === "string" && r["dir"].trim() !== ""
          ? resolve(r["dir"])
          : resolve(process.cwd(), ".lincode", "sessions");
      const sessionId =
        typeof r["sessionId"] === "string" && r["sessionId"].trim() !== ""
          ? r["sessionId"]
          : "default";
      const systemPrompt =
        typeof r["systemPrompt"] === "string"
          ? r["systemPrompt"]
          : "你是 LinCode 本地编程助手。";
      return { dir, sessionId, systemPrompt };
    },

    async activate(ctx, config) {
      let currentSessionId = config.sessionId;
      let store = new JsonlSessionStore(config.dir, currentSessionId);
      const report = await store.recover();
      const messages: ChatMessage[] = [...report.messages];

      if (report.truncatedTail) {
        ctx.logger.warn(`检测到会话 '${currentSessionId}' 尾部存在未完整写入的半行，已安全忽略`);
      }
      if (report.unfinishedToolCallsRecovered > 0) {
        ctx.logger.warn(
          `恢复时发现 ${report.unfinishedToolCallsRecovered} 个未完成工具调用，已标记效果未知`
        );
      }

      if (messages.length === 0 && config.systemPrompt.trim() !== "") {
        const sysMsg: ChatMessage = { role: "system", content: config.systemPrompt };
        messages.push(sysMsg);
        await store.appendMessage(sysMsg);
      }

      ctx.onDispose(async () => {
        await store.flush();
      });

      ctx.provide(SessionServiceKey, {
        getHistory() {
          return messages;
        },
        append(message: ChatMessage) {
          messages.push(message);
          void store.appendMessage(message).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.logger.error(`JSONL 追加写入失败: ${msg}`);
          });
        },
        clear() {
          messages.length = 0;
          void store.clear().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.logger.error(`JSONL 清空失败: ${msg}`);
          });
        },
        getSessionId() {
          return currentSessionId;
        },
        getStorageDir() {
          return config.dir;
        },
        async switchSession(targetSessionId: string) {
          await store.flush();
          const nextStore = new JsonlSessionStore(config.dir, targetSessionId);
          const nextReport = await nextStore.recover();
          const created = nextReport.messages.length === 0;

          store = nextStore;
          currentSessionId = targetSessionId;
          messages.length = 0;
          messages.push(...nextReport.messages);

          if (messages.length === 0 && config.systemPrompt.trim() !== "") {
            const sysMsg: ChatMessage = { role: "system", content: config.systemPrompt };
            messages.push(sysMsg);
            await store.appendMessage(sysMsg);
          }

          return {
            sessionId: currentSessionId,
            messages: [...messages],
            created
          };
        }
      });
    }
  };
}
