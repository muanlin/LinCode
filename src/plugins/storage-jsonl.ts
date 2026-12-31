/**
 * LinCode - JSONL 持久化会话插件 (storage-jsonl)
 *
 * 与 session-memory 提供完全相同的 SessionServiceKey，可无缝替换。
 * 支持按会话隔离的并发回合：切换或新建会话不会打断后台运行中的会话。
 */

import { randomBytes } from "node:crypto";
import { readdir, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { SessionServiceKey } from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";
import { JsonlSessionStore } from "../storage/jsonl-store.ts";
import { assertValidSessionId, buildForkSlice } from "../storage/fork-helper.ts";
import { SessionActivity } from "../storage/session-activity.ts";

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function createFreshSessionId(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `session-${stamp}-${randomBytes(2).toString("hex")}`;
}

export interface JsonlSessionConfig {
  dir: string;
  sessionId: string;
  systemPrompt: string;
}

interface LoadedSession {
  store: JsonlSessionStore;
  messages: ChatMessage[];
  persistedCount: number;
}

async function recoverAndPersistSession(
  store: JsonlSessionStore,
  sessionId: string,
  logger: { warn(message: string): void }
): Promise<{ messages: ChatMessage[]; persistedCount: number }> {
  const report = await store.recover();
  let persistedCount = report.messages.length - report.unfinishedToolCallsRecovered;

  if (report.truncatedTail) {
    logger.warn(`检测到会话 '${sessionId}' 尾部存在未完整写入的半行，已安全忽略`);
  }
  if (report.unfinishedToolCallsRecovered > 0) {
    logger.warn(
      `恢复时发现 ${report.unfinishedToolCallsRecovered} 个未完成工具调用，已标记效果未知`
    );
    // 合成结果必须落盘，且沿用最后有效事件时间，避免仅仅打开崩溃过的旧会话就让它在左侧列表跳到最上面。
    for (const msg of report.messages.slice(persistedCount)) {
      await store.appendMessage(msg, report.lastTimestamp);
    }
    await store.flush();
    persistedCount = report.messages.length;
  }

  return {
    messages: [...report.messages],
    persistedCount
  };
}

export function createJsonlSessionPlugin(): PluginDefinition<JsonlSessionConfig> {
  return definePlugin({
    id: "storage-jsonl",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "JSONL 会话存储",
    description: "本地持久化对话记录、崩溃恢复与多会话隔离。",
    category: "core",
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
          : createFreshSessionId();
      const systemPrompt =
        typeof r["systemPrompt"] === "string"
          ? r["systemPrompt"]
          : "你是 LinCode 本地编程助手。";
      return { dir, sessionId, systemPrompt };
    },

    async activate(ctx, config) {
      let currentSessionId = config.sessionId;
      const sessions = new Map<string, LoadedSession>();

      const seedSystemPrompt = (entry: LoadedSession): void => {
        if (entry.messages.length === 0 && config.systemPrompt.trim() !== "") {
          entry.messages.push({ role: "system", content: config.systemPrompt });
        }
      };

      const loadSessionEntry = async (
        sessionId: string
      ): Promise<{ entry: LoadedSession; created: boolean }> => {
        const existing = sessions.get(sessionId);
        if (existing) {
          return { entry: existing, created: false };
        }
        const nextStore = new JsonlSessionStore(config.dir, sessionId);
        const recovered = await recoverAndPersistSession(nextStore, sessionId, ctx.logger);
        const created = recovered.messages.length === 0;
        const entry: LoadedSession = {
          store: nextStore,
          messages: [...recovered.messages],
          persistedCount: recovered.persistedCount
        };
        // 仅在内存中预置 systemPrompt，直到出现首条真实对话消息时再懒落盘，避免空会话产生冗余文件
        seedSystemPrompt(entry);
        sessions.set(sessionId, entry);
        return { entry, created };
      };

      const ensureLoaded = async (sessionId: string): Promise<LoadedSession> => {
        return (await loadSessionEntry(sessionId)).entry;
      };

      await loadSessionEntry(currentSessionId);

      const activity = new SessionActivity((error) => {
        ctx.logger.error("回合结束后的会话切换失败: " + (error instanceof Error ? error.message : String(error)));
      });

      const resolveSessionId = (): string => activity.getTurnSessionId() ?? currentSessionId;

      const getLoaded = (sessionId: string): LoadedSession => {
        const entry = sessions.get(sessionId);
        if (entry) {
          return entry;
        }
        const fallback = sessions.get(currentSessionId);
        if (fallback) {
          return fallback;
        }
        const created: LoadedSession = {
          store: new JsonlSessionStore(config.dir, sessionId),
          messages: [],
          persistedCount: 0
        };
        seedSystemPrompt(created);
        sessions.set(sessionId, created);
        return created;
      };

      ctx.onDispose(async () => {
        await Promise.all([...sessions.values()].map((entry) => entry.store.flush()));
      });

      ctx.provide(SessionServiceKey, {
        async withTurn<T>(run: () => Promise<T>, targetSessionId?: string): Promise<T> {
          const sid = targetSessionId ?? currentSessionId;
          await ensureLoaded(sid);
          try {
            return await activity.withTurn(sid, run);
          } finally {
            // 仅在 activity.withTurn 退出（回合完全结束且 isTurnActive(sid) 为 false）后回收后台会话内存
            if (sid !== currentSessionId && !activity.isTurnActive(sid)) {
              const entry = sessions.get(sid);
              if (entry) {
                await entry.store.flush();
                if (sid !== currentSessionId && !activity.isTurnActive(sid)) {
                  sessions.delete(sid);
                }
              }
            }
          }
        },
        deferSessionChange: (change) => activity.defer(change),
        getHistory() {
          return getLoaded(resolveSessionId()).messages;
        },
        append(message: ChatMessage) {
          const entry = getLoaded(resolveSessionId());
          entry.messages.push(message);
          const toPersist = entry.messages.slice(entry.persistedCount);
          entry.persistedCount = entry.messages.length;
          const activeStore = entry.store;
          for (const msg of toPersist) {
            void activeStore.appendMessage(msg).catch((err: unknown) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              ctx.logger.error(`JSONL 追加写入失败: ${errMsg}`);
            });
          }
        },
        recordTurnEnd(event) {
          const entry = getLoaded(resolveSessionId());
          const activeStore = entry.store;
          void activeStore.appendTurnEnd({ ...event, type: "turn_end" }).catch((err: unknown) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            ctx.logger.error(`JSONL 回合诊断写入失败: ${errMsg}`);
          });
        },
        clear() {
          const sid = resolveSessionId();
          activity.assertCanMutate(sid);
          const entry = getLoaded(sid);
          entry.messages.length = 0;
          entry.persistedCount = 0;
          const activeStore = entry.store;
          seedSystemPrompt(entry);
          void activeStore.clear().catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            ctx.logger.error(`JSONL 清空失败: ${msg}`);
          });
        },
        getSessionId() {
          return resolveSessionId();
        },
        getStorageDir() {
          return config.dir;
        },
        async readSessionEvents(targetSessionId) {
          const loaded = sessions.get(targetSessionId);
          const targetStore = loaded?.store ?? new JsonlSessionStore(config.dir, targetSessionId);
          await targetStore.flush();
          return targetStore.readEvents();
        },
        async readSessionTimeline(targetSessionId) {
          const loaded = sessions.get(targetSessionId);
          const targetStore = loaded?.store ?? new JsonlSessionStore(config.dir, targetSessionId);
          await targetStore.flush();
          return targetStore.readTimelineEvents();
        },
        async listSessionIds() {
          try {
            const entries = await readdir(config.dir, { withFileTypes: true });
            const ids = entries
              .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
              .map((e) => e.name.slice(0, -".jsonl".length))
              .filter((id) => SESSION_ID_PATTERN.test(id));
            return [...new Set([currentSessionId, ...sessions.keys(), ...ids])];
          } catch (err: unknown) {
            if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
              return [...new Set([currentSessionId, ...sessions.keys()])];
            }
            throw err;
          }
        },
        async getSessionMessages(targetSessionId: string) {
          const loaded = sessions.get(targetSessionId);
          if (loaded) {
            return [...loaded.messages];
          }
          const targetReport = await new JsonlSessionStore(config.dir, targetSessionId).recover();
          return targetReport.messages.length > 0 ? targetReport.messages : undefined;
        },
        async deleteSession(targetSessionId: string) {
          const validId = assertValidSessionId(targetSessionId);
          if (validId === currentSessionId || activity.isTurnActive(validId)) {
            return false;
          }
          const loaded = sessions.get(validId);
          if (loaded) {
            await loaded.store.flush();
            sessions.delete(validId);
          }
          try {
            await unlink(resolve(config.dir, `${validId}.jsonl`));
            return true;
          } catch (err: unknown) {
            if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
              return false;
            }
            throw err;
          }
        },
        async switchSession(targetSessionId: string) {
          return activity.mutateSwitch(async () => {
            const validId = assertValidSessionId(targetSessionId);
            const oldId = currentSessionId;
            const oldEntry = sessions.get(oldId);
            if (oldEntry) {
              await oldEntry.store.flush();
            }

            const existing = sessions.get(validId);
            if (existing) {
              currentSessionId = validId;
              if (oldId !== currentSessionId && !activity.isTurnActive(oldId)) {
                sessions.delete(oldId);
              }
              return {
                sessionId: currentSessionId,
                messages: [...existing.messages],
                created: false
              };
            }

            const { entry, created } = await loadSessionEntry(validId);
            currentSessionId = validId;
            if (oldId !== currentSessionId && !activity.isTurnActive(oldId)) {
              sessions.delete(oldId);
            }
            return {
              sessionId: currentSessionId,
              messages: [...entry.messages],
              created
            };
          });
        },
        async forkSession(newSessionId, upToIndex, options) {
          const activate = options?.activate !== false;
          const runFork = async () => {
            const sourceSessionId = resolveSessionId();
            const sourceEntry = getLoaded(sourceSessionId);
            await sourceEntry.store.flush();
            const validId = assertValidSessionId(newSessionId);
            if (sessions.has(validId)) {
              throw new Error(`目标分叉会话 '${validId}' 已存在，禁止覆盖`);
            }
            const nextStore = new JsonlSessionStore(config.dir, validId);
            const existing = await nextStore.recover();
            if (existing.messages.length > 0) {
              throw new Error(`目标分叉会话 '${validId}' 已存在，禁止覆盖`);
            }

            const { messages: forkedMessages, forkedUpToIndex } = buildForkSlice(
              sourceEntry.messages,
              upToIndex
            );

            const shouldPersist = !activate || forkedMessages.some((m) => m.role !== "system");
            if (shouldPersist) {
              for (const msg of forkedMessages) {
                await nextStore.appendMessage(msg);
              }
              await nextStore.flush();
            }

            if (activate) {
              const oldId = currentSessionId;
              sessions.set(validId, {
                store: nextStore,
                messages: [...forkedMessages],
                persistedCount: shouldPersist ? forkedMessages.length : 0
              });
              currentSessionId = validId;
              if (oldId !== currentSessionId && !activity.isTurnActive(oldId)) {
                sessions.delete(oldId);
              }
            }

            return {
              sourceSessionId,
              sessionId: validId,
              forkedUpToIndex,
              messages: [...forkedMessages]
            };
          };

          if (activate) {
            return activity.mutateSwitch(async () => {
              const sourceSessionId = resolveSessionId();
              return activity.mutate(sourceSessionId, runFork, false);
            });
          }
          return activity.mutate(resolveSessionId(), runFork, true);
        }
      });
    }
  });
}
