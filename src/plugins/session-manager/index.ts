/**
 * LinCode - 官方会话管理插件 (session-manager)
 *
 * 提供 SessionManagerKey 服务，并自动向 CommandRegistry（若已装配）注册斜杠命令，
 * 向 ToolRegistry（若已装配）注册会话管理工具。
 *
 * 支持能力：
 * - 列出会话与搜索 (/sessions)
 * - 新建与分叉会话 (/new, /fork)
 * - 会话子命令管理 (/sessions list|find|switch|fork|export|delete)
 */

import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ChatMessage } from "../../contracts/model.ts";
import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  ToolRegistryKey,
  isSessionExportFormat,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionForkOptions,
  type SessionForkResult,
  type SessionManager,
  type SessionSearchMatch,
  type SessionSummary,
  type SessionSwitchResult,
  type SlashCommandIo
} from "../../contracts/services.ts";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";
import { normalizeWorkspaceStateDir } from "../../config/workspace-config.ts";
import { JsonlSessionStore, SESSION_FORMAT_VERSION } from "../../storage/jsonl-store.ts";
import { buildSessionTranscript } from "../../storage/session-transcript.ts";
import { formatAsMarkdown } from "../../storage/session-markdown.ts";
import {
  SESSION_ID_PATTERN,
  buildPreview,
  createUniqueSessionId,
  formatAsJsonl,
  makeSnippet,
  validateSessionId
} from "./helpers.ts";
import {
  openActiveDeleteConfirmModal,
  openForkNodeModal,
  openSessionListModal
} from "./modals.ts";

export interface SessionManagerConfig {
  rootDir: string;
  workspaceStateDir: string;
  dir?: string | undefined;
  exportDir: string;
  registerTools: boolean;
  registerCommands: boolean;
}

export function createSessionManagerPlugin(): PluginDefinition<SessionManagerConfig> {
  return {
    id: "session-manager",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [SessionManagerKey],
    requires: [SessionServiceKey],
    optionalRequires: [CommandRegistryKey, ToolRegistryKey, DialogServiceKey],

    validateConfig(raw: unknown): SessionManagerConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir = typeof r["rootDir"] === "string" ? resolve(r["rootDir"]) : process.cwd();
      const workspaceStateDir = normalizeWorkspaceStateDir(
        typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined
      );
      const dir =
        typeof r["dir"] === "string" && r["dir"].trim() !== ""
          ? resolve(rootDir, r["dir"])
          : undefined;
      const exportDir =
        typeof r["exportDir"] === "string" && r["exportDir"].trim() !== ""
          ? resolve(rootDir, r["exportDir"])
          : resolve(rootDir, "output", "sessions");
      const registerTools =
        typeof r["registerTools"] === "boolean" ? r["registerTools"] : true;
      const registerCommands =
        typeof r["registerCommands"] === "boolean" ? r["registerCommands"] : true;
      return { rootDir, workspaceStateDir, dir, exportDir, registerTools, registerCommands };
    },

    async activate(ctx, config) {
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const tools = ctx.getOptional(ToolRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);

      const sessionDir =
        config.dir ?? session.getStorageDir?.() ?? resolve(config.rootDir, config.workspaceStateDir, "sessions");

      const loadSessionMessages = async (targetId: string): Promise<ChatMessage[]> => {
        const currentId = session.getSessionId?.() ?? "default";
        if (targetId === currentId) {
          return [...session.getHistory()];
        }
        const fromService = await session.getSessionMessages?.(targetId);
        if (fromService && fromService.length > 0) {
          return [...fromService];
        }
        const store = new JsonlSessionStore(sessionDir, targetId);
        const report = await store.recover();
        if (report.messages.length === 0) {
          throw new Error(`会话 '${targetId}' 不存在或为空`);
        }
        return report.messages;
      };

      const readDiskSessionIds = async (): Promise<string[]> => {
        try {
          const entries = await readdir(sessionDir, { withFileTypes: true });
          return entries
            .filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
            .map((e) => e.name.slice(0, -".jsonl".length))
            .filter((id) => SESSION_ID_PATTERN.test(id));
        } catch (err: unknown) {
          if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
          }
          throw err;
        }
      };

      const readAllSessionIds = async (): Promise<Set<string>> => {
        const currentId = session.getSessionId?.() ?? "default";
        const [memIds, diskIds] = await Promise.all([
          Promise.resolve(session.listSessionIds?.() ?? []),
          readDiskSessionIds()
        ]);
        return new Set<string>([currentId, ...memIds, ...diskIds]);
      };

      const deleteActiveSession = async (interruptTurn = true): Promise<SessionSwitchResult> => {
        const oldId = manager.getCurrentSessionId();
        if (interruptTurn) {
          await ctx.emit("session:active-delete:before", { sessionId: oldId });
        }

        const result = await manager.createSession!();
        try {
          await session.deleteSession?.(oldId);
        } catch {
          // 旧会话内存清理失败不阻断流程
        }

        try {
          await unlink(resolve(sessionDir, `${oldId}.jsonl`));
        } catch (err: unknown) {
          if (!(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")) {
            throw err;
          }
        }

        await ctx.emit("session:active-deleted", { oldSessionId: oldId, newSessionId: result.sessionId });
        return result;
      };

      const deferSessionChange = (change: () => Promise<unknown>): boolean =>
        session.deferSessionChange?.(async () => {
          if (!ctx.signal.aborted) {
            await change();
          }
        }) === true;

      const manager: SessionManager = {
        getCurrentSessionId(): string {
          return session.getSessionId?.() ?? "default";
        },

        getSessionDir(): string {
          return sessionDir;
        },

        async createSession(sessionId?: string) {
          if (!session.switchSession) {
            throw new Error("当前会话存储插件不支持创建并切换会话");
          }
          const allIds = await readAllSessionIds();
          const explicitId = sessionId?.trim();
          const targetId =
            explicitId && explicitId !== ""
              ? validateSessionId(explicitId)
              : createUniqueSessionId(allIds);

          // 必须同时检查内存与磁盘中的会话，避免显式 ID 命中尚未落盘的内存会话时被误报为“新建”。
          if (explicitId && explicitId !== "" && allIds.has(targetId)) {
            throw new Error(`会话 '${targetId}' 已存在，如需切换请使用 /sessions switch ${targetId}`);
          }

          const result = await session.switchSession(targetId);
          await ctx.emit("session:switched", {
            sessionId: result.sessionId,
            created: true
          });
          return {
            ...result,
            created: true
          };
        },

        async forkSession(options?: SessionForkOptions): Promise<SessionForkResult> {
          if (!session.forkSession) {
            throw new Error("当前会话存储插件不支持会话分叉");
          }
          const allIds = await readAllSessionIds();
          const rawNewId = options?.newSessionId?.trim();
          const targetId =
            rawNewId && rawNewId !== ""
              ? validateSessionId(rawNewId)
              : createUniqueSessionId(allIds);

          const activate = options?.activate !== false;
          if (!activate && !session.deferSessionChange) {
            throw new Error("当前会话存储插件不支持分叉后保留活跃会话");
          }
          const result = await session.forkSession(targetId, options?.upToIndex, { activate });
          await ctx.emit("session:forked", {
            sourceSessionId: result.sourceSessionId,
            sessionId: result.sessionId,
            forkedUpToIndex: result.forkedUpToIndex
          });
          if (activate) {
            await ctx.emit("session:switched", {
              sessionId: result.sessionId,
              created: false
            });
          }
          return result;
        },

        async listSessions(): Promise<SessionSummary[]> {
          const currentId = manager.getCurrentSessionId();
          const allIds = await readAllSessionIds();
          const summaries: SessionSummary[] = [];

          for (const id of allIds) {
            if (id === currentId) {
              const history = session.getHistory();
              const hasNonSystem = history.some((m) => m.role !== "system");
              let updatedAt: string | undefined;
              try {
                const st = await stat(resolve(sessionDir, `${id}.jsonl`));
                updatedAt = st.mtime.toISOString();
              } catch {
                // 内存会话或尚未发出首条消息的懒落盘会话
              }
              if (!hasNonSystem && updatedAt === undefined) {
                continue;
              }
              summaries.push({
                sessionId: id,
                messageCount: history.length,
                updatedAt: updatedAt ?? new Date().toISOString(),
                preview: buildPreview(history),
                active: true
              });
              continue;
            }

            const memMsgs = await session.getSessionMessages?.(id);
            if (memMsgs !== undefined) {
              summaries.push({
                sessionId: id,
                messageCount: memMsgs.length,
                updatedAt: new Date().toISOString(),
                preview: buildPreview(memMsgs),
                active: false
              });
              continue;
            }

            try {
              const filePath = resolve(sessionDir, `${id}.jsonl`);
              const [st, report] = await Promise.all([
                stat(filePath),
                new JsonlSessionStore(sessionDir, id).recover()
              ]);
              summaries.push({
                sessionId: id,
                messageCount: report.messages.length,
                updatedAt: st.mtime.toISOString(),
                preview: buildPreview(report.messages),
                active: false
              });
            } catch {
              // 忽略损坏或无法恢复的会话文件
            }
          }

          summaries.sort((a, b) => {
            if (a.active !== b.active) {
              return a.active ? -1 : 1;
            }
            return b.updatedAt.localeCompare(a.updatedAt);
          });
          return summaries;
        },

        async findSessions(query: string): Promise<SessionSearchMatch[]> {
          const trimmed = query.trim();
          if (trimmed === "") {
            throw new Error("查找关键词不能为空");
          }
          const queryLower = trimmed.toLowerCase();
          const currentId = manager.getCurrentSessionId();
          const allIds = await readAllSessionIds();
          const matches: SessionSearchMatch[] = [];

          for (const id of allIds) {
            let messages: ChatMessage[] = [];
            if (id === currentId) {
              messages = session.getHistory();
            } else {
              const memMsgs = await session.getSessionMessages?.(id);
              if (memMsgs !== undefined) {
                messages = memMsgs;
              } else {
                try {
                  const report = await new JsonlSessionStore(sessionDir, id).recover();
                  messages = report.messages;
                } catch {
                  continue;
                }
              }
            }

            const snippets: string[] = [];
            let matchCount = 0;

            if (id.toLowerCase().includes(queryLower)) {
              matchCount += 1;
              snippets.push(`[sessionId] ${id}`);
            }

            for (const msg of messages) {
              if (msg.content.toLowerCase().includes(queryLower)) {
                matchCount += 1;
                if (snippets.length < 3) {
                  snippets.push(`[${msg.role}] ${makeSnippet(msg.content, queryLower)}`);
                }
              }
            }

            if (matchCount > 0) {
              matches.push({
                sessionId: id,
                active: id === currentId,
                matchCount,
                snippets
              });
            }
          }

          matches.sort((a, b) => b.matchCount - a.matchCount);
          return matches;
        },

        async switchSession(sessionId: string) {
          const validId = validateSessionId(sessionId);
          if (!session.switchSession) {
            throw new Error("当前会话存储插件不支持切换会话");
          }
          const result = await session.switchSession(validId);
          await ctx.emit("session:switched", {
            sessionId: result.sessionId,
            created: result.created
          });
          return result;
        },

        async exportSession(options): Promise<SessionExportResult> {
          const targetId = validateSessionId(options.sessionId ?? manager.getCurrentSessionId());
          const format: SessionExportFormat = options.format ?? "md";
          let content: string;
          if (format === "transcript") {
            const directory = config.rootDir;
            let events = await session.readSessionTimeline?.(targetId) ?? await session.readSessionEvents?.(targetId);
            const active = targetId === manager.getCurrentSessionId();
            const memory = events ? undefined : active ? session.getHistory() : await session.getSessionMessages?.(targetId);
            if (!events && !memory?.length && !active) {
              events = await new JsonlSessionStore(sessionDir, targetId).readTimelineEvents();
              if (!events) throw new Error(`会话 '${targetId}' 不存在`);
            }
            const snapshot = events ?? (memory ?? []).map((message, index) => ({
              formatVersion: SESSION_FORMAT_VERSION,
              sessionId: targetId,
              seq: index + 1,
              timestamp: new Date(message.time?.start ?? 0).toISOString(),
              type: "message" as const,
              message
            }));
            content = JSON.stringify(buildSessionTranscript(snapshot, { sessionId: targetId, directory }), null, 2) + "\n";
          } else {
            const messages = await loadSessionMessages(targetId);
            if (format === "md") {
              const events = await session.readSessionTimeline?.(targetId) ?? await session.readSessionEvents?.(targetId);
              content = formatAsMarkdown(targetId, messages, events?.filter((event) => event.type === "turn_end") ?? []);
            } else if (format === "json") {
              content = JSON.stringify(
                {
                  sessionId: targetId,
                  exportedAt: new Date().toISOString(),
                  messageCount: messages.length,
                  messages
                },
                null,
                2
              );
            } else if (format === "jsonl") {
              const events = await session.readSessionTimeline?.(targetId) ?? await session.readSessionEvents?.(targetId);
              content = events
                ? events.map((event) => JSON.stringify(event)).join("\n") + (events.length > 0 ? "\n" : "")
                : formatAsJsonl(targetId, messages);
            } else {
              throw new Error(`不支持的导出格式 '${String(format)}'，仅支持 md / json / jsonl / transcript`);
            }
          }

          let outputPath: string | undefined;
          if (options.outputPath !== undefined && options.outputPath.trim() !== "") {
            outputPath = await resolveSafeWritePath(config.rootDir, options.outputPath);
            await mkdir(dirname(outputPath), { recursive: true });
            await writeFile(outputPath, content, { encoding: "utf-8", flag: format === "transcript" ? "wx" : "w" });
          }

          return {
            sessionId: targetId,
            format,
            content,
            outputPath
          };
        },

        async deleteSession(sessionId: string): Promise<void> {
          const validId = validateSessionId(sessionId);
          const currentId = manager.getCurrentSessionId();
          if (validId === currentId) {
            throw new Error(
              `不能删除当前活跃会话 '${validId}'，请使用 deleteActiveSession() 或 /sessions delete-active`
            );
          }
          const deletedMemory = (await session.deleteSession?.(validId)) === true;
          let deletedDisk = false;
          const filePath = resolve(sessionDir, `${validId}.jsonl`);
          try {
            await unlink(filePath);
            deletedDisk = true;
          } catch (err: unknown) {
            if (
              !(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")
            ) {
              throw err;
            }
          }
          if (!deletedMemory && !deletedDisk) {
            throw new Error(`会话 '${validId}' 不存在`);
          }
          await ctx.emit("session:deleted", { sessionId: validId });
        },

        deleteActiveSession: () => deleteActiveSession()
      };

      ctx.provide(SessionManagerKey, manager);

      const disposers: Disposer[] = [];
      ctx.onDispose(() => {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          disposers[i]!();
        }
      });

      const printSessions = async (io: { raw: (line: string) => void; info: (msg: string) => void }) => {
        if (dialog) {
          await openSessionListModal(dialog, manager, config.exportDir);
          return;
        }
        const list = await manager.listSessions();
        if (list.length === 0) {
          io.info("暂无会话记录。");
          return;
        }
        io.raw("");
        io.raw(`会话列表 (共 ${list.length} 个):`);
        for (const item of list) {
          const mark = item.active ? "*" : " ";
          io.raw(`  ${mark} ${item.sessionId}  (${item.messageCount} 条)  ${item.preview}`);
        }
        io.raw("");
      };

      const printFind = async (
        keyword: string,
        io: { raw: (line: string) => void; info: (msg: string) => void; warn: (msg: string) => void }
      ) => {
        if (dialog) {
          await openSessionListModal(dialog, manager, config.exportDir, keyword.trim());
          return;
        }
        if (!keyword.trim()) {
          io.warn("用法: /sessions find <关键词>");
          return;
        }
        const results = await manager.findSessions(keyword);
        if (results.length === 0) {
          io.info(`未找到包含 '${keyword}' 的会话。`);
          return;
        }
        io.raw("");
        io.raw(`查找 '${keyword}' 命中 ${results.length} 个会话:`);
        for (const item of results) {
          const mark = item.active ? "*" : " ";
          io.raw(`  ${mark} ${item.sessionId}  (命中 ${item.matchCount} 处)`);
          for (const snippet of item.snippets) {
            io.raw(`      ${snippet}`);
          }
        }
        io.raw("");
      };

      const executeForkCommand = async (
        args: string[],
        io: { info: (msg: string) => void; error: (msg: string) => void }
      ) => {
        const first = args[0]?.trim();
        if (!first && dialog) {
          openForkNodeModal(dialog, manager, session.getHistory());
          return;
        }
        try {
          let upToIndex: number | undefined;
          let newSessionId: string | undefined;
          if (first && first.toLowerCase() !== "latest") {
            const parsed = Number(first);
            if (!Number.isInteger(parsed)) {
              throw new Error("用法: /fork [节点序号|latest] [新会话ID]");
            }
            upToIndex = parsed;
            newSessionId = args[1];
          } else {
            newSessionId = args[1];
          }
          const res = await manager.forkSession!({ upToIndex, newSessionId });
          if (!dialog) {
            io.info(
              `已从 '${res.sourceSessionId}' 的节点 #${res.forkedUpToIndex} 分叉出新会话 '${res.sessionId}'（共 ${res.messages.length} 条消息）。`
            );
          }
        } catch (err: unknown) {
          io.error(err instanceof Error ? err.message : String(err));
        }
      };

      const executeExportCommand = async (
        args: readonly string[],
        io: SlashCommandIo,
        defaultFormat: SessionExportFormat = "md"
      ) => {
        const first = args[0]?.toLowerCase();
        const second = args[1]?.toLowerCase();
        const formatOnly = isSessionExportFormat(first) && !isSessionExportFormat(second);
        const targetId = validateSessionId((formatOnly ? undefined : args[0]) ?? manager.getCurrentSessionId());
        const format = (formatOnly ? first : second) ?? defaultFormat;
        if (!isSessionExportFormat(format)) {
          io.warn("导出格式仅支持 md / json / jsonl / transcript");
          return;
        }
        const extension = format === "transcript" ? "transcript.json" : format;
        const requestedPath = args.slice(formatOnly ? 1 : 2).join(" ").replace(/^(["'])(.*)\1$/, "$2");
        const outputPath = requestedPath || resolve(config.exportDir, `${targetId}.${extension}`);
        const result = await manager.exportSession({ sessionId: targetId, format, outputPath });
        const status = `已导出会话 '${result.sessionId}' (${result.format}) -> ${result.outputPath}`;
        if (dialog) {
          await openSessionListModal(dialog, manager, config.exportDir, "", `✓ ${status}`);
        } else {
          io.info(status);
        }
      };

      if (commands && config.registerCommands) {
        disposers.push(
          commands.register({
            name: "/export",
            description: "导出会话记录，默认使用 结构化 JSON",
            usage: "/export [id] [transcript|md|json|jsonl] [path]",
            async execute({ args, io }) {
              try {
                await executeExportCommand(args, io, "transcript");
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
            }
          })
        );
        disposers.push(
          commands.register({
            name: "/fork",
            description: "从指定节点分叉新会话",
            usage: "/fork [序号] [新ID]",
            execute: async ({ args, io }) => {
              await executeForkCommand(args, io);
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/new",
            description: "新建独立会话",
            usage: "/new [id]",
            execute: async ({ args, io }) => {
              try {
                const res = await manager.createSession!(args[0]);
                if (!dialog) {
                  io.info(`已新建会话 '${res.sessionId}'（${resolve(sessionDir, `${res.sessionId}.jsonl`)}）。`);
                }
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/sessions",
            description: "浏览、搜索、切换、分叉、导出或删除会话",
            usage: "/sessions [list|find|switch|fork|export|delete|delete-active]",
            execute: async ({ args, io }) => {
              if (args.length === 0) {
                await printSessions(io);
                return;
              }
              const sub = (args[0] ?? "help").toLowerCase();
              try {
                switch (sub) {
                  case "list":
                  case "ls": {
                    await printSessions(io);
                    return;
                  }
                  case "find":
                  case "search": {
                    await printFind(args.slice(1).join(" "), io);
                    return;
                  }
                  case "switch": {
                    const targetId = args[1];
                    if (!targetId) {
                      if (dialog) {
                        await openSessionListModal(dialog, manager, config.exportDir);
                      } else {
                        io.warn("用法: /sessions switch <sessionId>");
                      }
                      return;
                    }
                    const res = await manager.switchSession(targetId);
                    if (!dialog) {
                      io.info(
                        res.created
                          ? `已新建并切换到会话 '${res.sessionId}'。`
                          : `已切换到会话 '${res.sessionId}'（历史 ${res.messages.length} 条）。`
                      );
                    }
                    return;
                  }
                  case "export": {
                    await executeExportCommand(args.slice(1), io);
                    return;
                  }
                  case "delete":
                  case "del":
                  case "rm": {
                    const targetId = args[1];
                    if (!targetId) {
                      if (dialog) {
                        await openSessionListModal(
                          dialog,
                          manager,
                          config.exportDir,
                          "",
                          "请选择要删除的会话并按 Del / 点击 [Del 删除]"
                        );
                      } else {
                        io.warn("用法: /sessions delete <sessionId>");
                      }
                      return;
                    }
                    if (targetId === manager.getCurrentSessionId()) {
                      if (dialog) {
                        openActiveDeleteConfirmModal(dialog, manager, targetId, false);
                      } else if (args.includes("--yes") || args.includes("-y")) {
                        const res = await manager.deleteActiveSession!();
                        io.info(`已删除活跃会话 '${targetId}'，已切换到新会话 '${res.sessionId}'。`);
                      } else {
                        io.warn(
                          `删除当前活跃会话将清空所有状态并返回欢迎页，请加 --yes 确认: /sessions delete ${targetId} --yes`
                        );
                      }
                      return;
                    }
                    await manager.deleteSession(targetId);
                    if (dialog) {
                      await openSessionListModal(
                        dialog,
                        manager,
                        config.exportDir,
                        "",
                        `✓ 已删除会话 '${targetId}'`
                      );
                    } else {
                      io.info(`已删除会话 '${targetId}'。`);
                    }
                    return;
                  }
                  case "fork": {
                    await executeForkCommand(args.slice(1), io);
                    return;
                  }
                  case "delete-active": {
                    const currentId = manager.getCurrentSessionId();
                    if (dialog) {
                      openActiveDeleteConfirmModal(dialog, manager, currentId, false);
                    } else if (args.includes("--yes") || args.includes("-y")) {
                      const res = await manager.deleteActiveSession!();
                      io.info(`已删除活跃会话 '${currentId}'，已切换到新会话 '${res.sessionId}'。`);
                    } else {
                      io.warn(
                        `删除当前活跃会话将清空所有状态并返回欢迎页，请加 --yes 确认: /sessions delete-active --yes`
                      );
                    }
                    return;
                  }
                  default: {
                    io.raw("");
                    io.raw("会话管理命令:");
                    io.raw("  /sessions list                        列出所有会话");
                    io.raw("  /sessions find <关键词>               查找匹配的会话");
                    io.raw("  /sessions switch <id>                 切换或新建会话");
                    io.raw("  /sessions fork [节点序号] [新ID]       从指定节点分叉出新会话");
                    io.raw("  /sessions export [id] [md|json|jsonl|transcript] [path]  导出会话");
                    io.raw("  /sessions delete <id>                 删除指定会话（活跃会话会弹窗确认）");
                    io.raw("  /sessions delete-active               删除当前活跃会话并重置欢迎页");
                    io.raw("");
                    return;
                  }
                }
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
            }
          })
        );
      }

      if (tools && config.registerTools) {
        disposers.push(
          tools.register({
            name: "session_list",
            description: "列出所有会话",
            parameters: { type: "object", properties: {} },
            async execute() {
              const list = await manager.listSessions();
              return JSON.stringify(list, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_search",
            description: "按关键词查找会话",
            parameters: {
              type: "object",
              properties: {
                query: { type: "string", description: "搜索关键词" }
              },
              required: ["query"]
            },
            async execute(args) {
              const query = typeof args["query"] === "string" ? args["query"] : "";
              const matches = await manager.findSessions(query);
              return JSON.stringify(matches, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_export",
            description: "导出会话 (md/json/jsonl/transcript)",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "会话 ID，默认当前会话" },
                format: { type: "string", description: "导出格式: md / json / jsonl / transcript" },
                outputPath: { type: "string", description: "可选输出文件路径" }
              }
            },
            async execute(args) {
              const sessionId =
                typeof args["sessionId"] === "string" ? args["sessionId"] : undefined;
              const format =
                isSessionExportFormat(args["format"])
                  ? args["format"]
                  : "md";
              const outputPath =
                typeof args["outputPath"] === "string" ? args["outputPath"] : undefined;
              const res = await manager.exportSession({ sessionId, format, outputPath });
              return JSON.stringify(res, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_create",
            description: "新建唯一 ID 的会话，并在当前对话回合结束后切换过去",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "可选，自定义唯一会话 ID（留空自动生成）" }
              }
            },
            async execute(args) {
              const requestedId = typeof args["sessionId"] === "string" ? args["sessionId"].trim() : "";
              const sessionId = requestedId ? validateSessionId(requestedId) : undefined;
              if (deferSessionChange(() => manager.createSession!(sessionId))) {
                return JSON.stringify({ sessionId, switchDeferred: true });
              }
              const res = await manager.createSession!(sessionId);
              return JSON.stringify(
                {
                  ...res,
                  filePath: resolve(sessionDir, `${res.sessionId}.jsonl`)
                },
                null,
                2
              );
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_switch",
            description: "在当前对话回合结束后切换或新建会话",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "目标会话 ID" }
              },
              required: ["sessionId"]
            },
            async execute(args) {
              const sessionId = validateSessionId(typeof args["sessionId"] === "string" ? args["sessionId"] : "");
              if (deferSessionChange(() => manager.switchSession(sessionId))) {
                return JSON.stringify({ sessionId, switchDeferred: true });
              }
              const res = await manager.switchSession(sessionId);
              return JSON.stringify(res, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_fork",
            description: "从当前会话指定消息索引分叉，并在当前对话回合结束后切换过去",
            parameters: {
              type: "object",
              properties: {
                upToIndex: {
                  type: "number",
                  description: "分叉截断的消息索引（0-based，含该节点），省略则从末尾分叉"
                },
                newSessionId: {
                  type: "string",
                  description: "可选，新分叉会话 ID"
                }
              }
            },
            async execute(args) {
              const upToIndex =
                typeof args["upToIndex"] === "number" ? args["upToIndex"] : undefined;
              const newSessionId =
                typeof args["newSessionId"] === "string" ? args["newSessionId"] : undefined;
              let branch: SessionForkResult | undefined;
              const switchDeferred = deferSessionChange(async () => {
                if (branch) {
                  const branchId = branch.sessionId;
                  if ((await readAllSessionIds()).has(branchId)) {
                    await manager.switchSession(branchId);
                  }
                }
              });
              branch = await manager.forkSession!({ upToIndex, newSessionId, activate: !switchDeferred });
              return JSON.stringify(switchDeferred ? { ...branch, switchDeferred } : branch, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_delete",
            description: "删除会话（非活跃会话直接删除；若为当前活跃会话且在交互终端下，将弹窗确认后打断输出并重置）",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "要删除的会话 ID" }
              },
              required: ["sessionId"]
            },
            async execute(args, signal) {
              const sessionId = typeof args["sessionId"] === "string" ? args["sessionId"] : "";
              if (sessionId.trim() === manager.getCurrentSessionId() && dialog) {
                const targetId = sessionId.trim();
                let confirmed = false;
                const deferred = deferSessionChange(async () => {
                  if (confirmed) {
                    if (targetId === manager.getCurrentSessionId()) {
                      await deleteActiveSession(false);
                    } else {
                      await manager.deleteSession(targetId);
                    }
                  }
                });
                await new Promise<void>((resolveConfirm) => {
                  openActiveDeleteConfirmModal(dialog, manager, targetId, false, (accepted) => {
                    confirmed = accepted && !signal?.aborted;
                    resolveConfirm();
                  }, !deferred);
                });
                return confirmed
                  ? `已确认删除会话 '${targetId}'${deferred ? "，将在本轮结束后执行" : ""}`
                  : `用户已取消删除当前活跃会话 '${targetId}'`;
              }
              await manager.deleteSession(sessionId);
              return `已删除会话 '${sessionId}'`;
            }
          })
        );
      }
    }
  };
}
