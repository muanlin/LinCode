/**
 * LinCode - 官方会话管理插件 (session-manager)
 *
 * 提供 SessionManagerKey 服务，并自动向 CommandRegistry（若已装配）注册斜杠命令，
 * 向 ToolRegistry（若已装配）注册会话管理工具。
 *
 * 支持能力：
 * - 列出会话 (/sessions, /session list)
 * - 查找会话 (/find-session <关键词>, /session find <关键词>)
 * - 切换会话 (/switch <id>, /session switch <id>)
 * - 导出会话 (/session export [id] [md|json|jsonl] [path])
 * - 删除会话 (/session delete <id>)
 */

import { randomBytes } from "node:crypto";
import { access, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";
import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  ToolRegistryKey,
  type DialogOption,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionForkOptions,
  type SessionForkResult,
  type SessionManager,
  type SessionSearchMatch,
  type SessionSummary,
  type SessionSwitchResult
} from "../contracts/services.ts";
import { JsonlSessionStore } from "../storage/jsonl-store.ts";

export interface SessionManagerConfig {
  dir?: string | undefined;
  exportDir: string;
  registerTools: boolean;
  registerCommands: boolean;
}

const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function createUniqueSessionId(existingIds: ReadonlySet<string>): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  for (let i = 0; i < 8; i += 1) {
    const candidate = `ses_${stamp}_${randomBytes(3).toString("hex")}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `ses_${stamp}_${Date.now().toString(36)}`;
}

function validateSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new Error(`非法的 sessionId '${sessionId}'，仅允许字母、数字、下划线与连字符`);
  }
  return trimmed;
}

function resolveSafeExportPath(rawPath: string, baseDir: string): string {
  const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath);
  const rel = relative(baseDir, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`导出路径越界: '${rawPath}' 必须位于 '${baseDir}' 内`);
  }
  return resolved;
}

function buildPreview(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim() !== "");
  const target = firstUser ?? messages.find((m) => m.role !== "system" && m.content.trim() !== "");
  if (!target) {
    return "(空会话)";
  }
  const singleLine = target.content.replace(/\r?\n/g, " ").trim();
  return singleLine.length > 48 ? `${singleLine.slice(0, 45)}...` : singleLine;
}

function formatAsMarkdown(sessionId: string, messages: readonly ChatMessage[]): string {
  const lines: string[] = [
    `# LinCode 会话导出: ${sessionId}`,
    "",
    `- 导出时间: ${new Date().toISOString()}`,
    `- 消息数: ${messages.length}`,
    ""
  ];

  for (const msg of messages) {
    lines.push(`## [${msg.role}]`);
    lines.push("");
    if (msg.content.trim() !== "") {
      lines.push(msg.content);
      lines.push("");
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      lines.push("```json");
      lines.push(JSON.stringify(msg.toolCalls, null, 2));
      lines.push("```");
      lines.push("");
    }
  }
  return lines.join("\n");
}

function formatAsJsonl(sessionId: string, messages: readonly ChatMessage[]): string {
  const now = new Date().toISOString();
  return (
    messages
      .map((message, idx) =>
        JSON.stringify({
          formatVersion: 1,
          sessionId,
          seq: idx + 1,
          timestamp: now,
          type: "message",
          message
        })
      )
      .join("\n") + (messages.length > 0 ? "\n" : "")
  );
}

function makeSnippet(text: string, queryLower: string): string {
  const clean = text.replace(/\r?\n/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(queryLower);
  if (idx === -1) {
    return clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;
  }
  const start = Math.max(0, idx - 20);
  const end = Math.min(clean.length, idx + queryLower.length + 36);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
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
      const dir =
        typeof r["dir"] === "string" && r["dir"].trim() !== ""
          ? resolve(r["dir"])
          : undefined;
      const exportDir =
        typeof r["exportDir"] === "string" && r["exportDir"].trim() !== ""
          ? resolve(r["exportDir"])
          : resolve(process.cwd(), ".lincode", "exports");
      const registerTools =
        typeof r["registerTools"] === "boolean" ? r["registerTools"] : true;
      const registerCommands =
        typeof r["registerCommands"] === "boolean" ? r["registerCommands"] : true;
      return { dir, exportDir, registerTools, registerCommands };
    },

    async activate(ctx, config) {
      const session = ctx.get(SessionServiceKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const tools = ctx.getOptional(ToolRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);

      const sessionDir =
        config.dir ?? session.getStorageDir?.() ?? resolve(process.cwd(), ".lincode", "sessions");

      const fileExists = async (targetId: string): Promise<boolean> => {
        try {
          await access(resolve(sessionDir, `${targetId}.jsonl`));
          return true;
        } catch {
          return false;
        }
      };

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
          const targetId =
            sessionId && sessionId.trim() !== ""
              ? validateSessionId(sessionId)
              : createUniqueSessionId(allIds);

          if (sessionId && sessionId.trim() !== "" && (await fileExists(targetId))) {
            throw new Error(`会话 '${targetId}' 已存在，如需切换请使用 /switch ${targetId}`);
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

          const result = await session.forkSession(targetId, options?.upToIndex);
          await ctx.emit("session:forked", {
            sourceSessionId: result.sourceSessionId,
            sessionId: result.sessionId,
            forkedUpToIndex: result.forkedUpToIndex
          });
          await ctx.emit("session:switched", {
            sessionId: result.sessionId,
            created: false
          });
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
          const messages = await loadSessionMessages(targetId);

          let content: string;
          if (format === "md") {
            content = formatAsMarkdown(targetId, messages);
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
            content = formatAsJsonl(targetId, messages);
          } else {
            throw new Error(`不支持的导出格式 '${String(format)}'，仅支持 md / json / jsonl`);
          }

          let outputPath: string | undefined;
          if (options.outputPath !== undefined && options.outputPath.trim() !== "") {
            outputPath = resolveSafeExportPath(options.outputPath, process.cwd());
            await mkdir(dirname(outputPath), { recursive: true });
            await writeFile(outputPath, content, "utf-8");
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
              `不能删除当前活跃会话 '${validId}'，请使用 deleteActiveSession() 或 /session delete-active`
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

        async deleteActiveSession(): Promise<SessionSwitchResult> {
          const oldId = manager.getCurrentSessionId();

          // 0. 通知 UI/Runner 强制打断正在进行的模型输出
          await ctx.emit("session:active-delete:before", { sessionId: oldId });

          // 1. 新建空白会话并切换过去（复用 createSession 逻辑）
          const result = await manager.createSession!();

          // 2. 删除旧会话的内存数据
          try {
            await session.deleteSession?.(oldId);
          } catch {
            // 旧会话内存清理失败不阻断流程
          }

          // 3. 删除旧会话的 JSONL 磁盘文件
          const oldFilePath = resolve(sessionDir, `${oldId}.jsonl`);
          try {
            await unlink(oldFilePath);
          } catch (err: unknown) {
            if (
              !(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")
            ) {
              throw err;
            }
          }

          // 4. 触发事件通知所有插件清理残留状态
          await ctx.emit("session:active-deleted", {
            oldSessionId: oldId,
            newSessionId: result.sessionId
          });

          return result;
        }
      };

      ctx.provide(SessionManagerKey, manager);

      const disposers: Disposer[] = [];
      ctx.onDispose(() => {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          disposers[i]!();
        }
      });

      const toModalOptions = (list: readonly SessionSummary[]): DialogOption[] =>
        list.map((item) => ({
          id: item.sessionId,
          label: item.sessionId,
          badge: item.active ? "*" : undefined,
          description: `(${item.messageCount} 条) ${item.preview}`
        }));

      const openActiveDeleteConfirm = (
        targetId: string,
        usePush: boolean,
        onFinished?: (confirmed: boolean) => void
      ): void => {
        if (!dialog) {
          onFinished?.(false);
          return;
        }
        let settled = false;
        const finish = (confirmed: boolean): void => {
          if (settled) {
            return;
          }
          settled = true;
          onFinished?.(confirmed);
        };
        const spec = {
          title: "⚠️ 确认删除当前活跃会话",
          subtitle: `将永久删除 '${targetId}'、打断当前输出、重置所有工具状态并返回欢迎页`,
          items: [
            {
              id: "confirm",
              label: "确认删除并重置",
              description: "永久删除当前会话记录，清空工具/任务状态并刷新欢迎页"
            },
            {
              id: "cancel",
              label: "取消",
              description: usePush ? "返回会话列表" : "保留当前会话"
            }
          ],
          footerHint: "↑/↓ 选择 · Enter 确认 · Esc 取消",
          onSelect: async (choice: DialogOption) => {
            if (choice.id === "confirm") {
              finish(true);
              dialog.closeModal();
              await manager.deleteActiveSession!();
              return;
            }
            finish(false);
            if (usePush && dialog.popModal) {
              dialog.popModal();
            } else {
              dialog.closeModal();
            }
          },
          onClose: () => {
            finish(false);
          }
        };
        if (usePush && dialog.pushModal) {
          dialog.pushModal(spec);
        } else {
          dialog.openModal(spec);
        }
      };

      const openSessionModal = async (
        initialQuery = "",
        statusMessage?: string
      ): Promise<void> => {
        if (!dialog) {
          return;
        }
        const list = await manager.listSessions();
        dialog.openModal({
          title: "Search sessions",
          subtitle: `Sessions (${list.length}) · active: ${manager.getCurrentSessionId()}`,
          searchable: true,
          initialQuery,
          items: toModalOptions(list),
          statusMessage,
          actions: [
            { key: "switch", label: "enter switch" },
            { key: "export", label: "ctrl+e export" },
            { key: "delete", label: "del delete" }
          ],
          onSelect: async (item) => {
            await manager.switchSession(item.id);
            dialog.closeModal();
          },
          onAction: async (actionKey, item) => {
            try {
              if (actionKey === "switch") {
                await manager.switchSession(item.id);
                dialog.closeModal();
                return;
              }
              if (actionKey === "export") {
                const outPath = resolve(config.exportDir, `${item.id}.md`);
                const res = await manager.exportSession({
                  sessionId: item.id,
                  format: "md",
                  outputPath: outPath
                });
                dialog.updateModal({
                  statusMessage: `✓ 已导出 '${res.sessionId}' -> ${res.outputPath}`
                });
                return;
              }
              if (actionKey === "delete") {
                if (item.id === manager.getCurrentSessionId()) {
                  openActiveDeleteConfirm(item.id, true);
                  return;
                }
                await manager.deleteSession(item.id);
                const updated = await manager.listSessions();
                dialog.updateModal({
                  subtitle: `共 ${updated.length} 个会话 · 当前: ${manager.getCurrentSessionId()}`,
                  items: toModalOptions(updated),
                  statusMessage: `✓ 已删除会话 '${item.id}'`
                });
              }
            } catch (err: unknown) {
              dialog.updateModal({
                statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
              });
            }
          }
        });
      };

      const openForkModal = async (statusMessage?: string): Promise<void> => {
        if (!dialog) {
          return;
        }
        const history = session.getHistory();
        const items: DialogOption[] = [];
        for (let idx = history.length - 1; idx >= 0; idx -= 1) {
          const msg = history[idx]!;
          if (msg.role === "system") {
            continue;
          }
          const singleLine = msg.content.replace(/\r?\n/g, " ").trim();
          const summary =
            singleLine.length > 52
              ? `${singleLine.slice(0, 49)}...`
              : singleLine || (msg.toolCalls ? `(调用 ${msg.toolCalls.length} 个工具)` : "(空)");
          items.push({
            id: String(idx),
            label: `#${idx} [${msg.role}] ${summary}`,
            badge: idx === history.length - 1 ? "最新" : undefined
          });
        }
        if (items.length === 0) {
          dialog.openModal({
            title: "分叉会话 (Fork)",
            subtitle: `当前会话 '${manager.getCurrentSessionId()}' 暂无可分叉的对话节点`,
            lines: ["请先发送至少一条消息后再执行 /fork。"],
            footerHint: "Esc 关闭"
          });
          return;
        }
        dialog.openModal({
          title: "分叉会话 (Fork)",
          subtitle: `源会话: ${manager.getCurrentSessionId()} · 选择分叉节点 (Append-only)`,
          searchable: true,
          items,
          statusMessage,
          footerHint: "↑/↓ 选择节点 · Enter 从该节点分叉并切换 · Esc 取消",
          onSelect: async (item) => {
            try {
              const upToIndex = Number(item.id);
              await manager.forkSession!({ upToIndex });
              dialog.closeModal();
            } catch (err: unknown) {
              dialog.updateModal({
                statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
              });
            }
          }
        });
      };

      const printSessions = async (io: { raw: (line: string) => void; info: (msg: string) => void }) => {
        if (dialog) {
          await openSessionModal();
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
          await openSessionModal(keyword.trim());
          return;
        }
        if (!keyword.trim()) {
          io.warn("用法: /find-session <关键词>");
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
          await openForkModal();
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

      if (commands && config.registerCommands) {
        disposers.push(
          commands.register({
            name: "/fork",
            description: "从指定节点分叉出新会话 (Append-only)",
            usage: "/fork [节点序号|latest] [新会话ID]",
            execute: async ({ args, io }) => {
              await executeForkCommand(args, io);
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/sessions",
            aliases: ["/ls-sessions"],
            description: "管理与切换会话",
            usage: "/sessions",
            execute: async ({ io }) => {
              await printSessions(io);
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/find-session",
            aliases: ["/find"],
            description: "查找历史会话",
            usage: "/find-session <关键词>",
            execute: async ({ rawArgs, io }) => {
              await printFind(rawArgs, io);
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/new",
            description: "新建唯一 ID 会话并在 sessions 目录创建对应 jsonl 文件",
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
            name: "/switch",
            description: "切换或新建会话",
            usage: "/switch <id>",
            execute: async ({ args, io }) => {
              const targetId = args[0];
              if (!targetId) {
                io.warn("用法: /switch <sessionId>");
                return;
              }
              try {
                const res = await manager.switchSession(targetId);
                if (!dialog) {
                  io.info(
                    res.created
                      ? `已新建并切换到会话 '${res.sessionId}'。`
                      : `已切换到会话 '${res.sessionId}'（历史 ${res.messages.length} 条）。`
                  );
                }
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                if (dialog) {
                  await openSessionModal("", `✗ ${msg}`);
                } else {
                  io.error(msg);
                }
              }
            }
          })
        );

        disposers.push(
          commands.register({
            name: "/session",
            description: "会话子命令管理",
            usage: "/session <子命令>",
            execute: async ({ args, io }) => {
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
                        await openSessionModal();
                      } else {
                        io.warn("用法: /session switch <sessionId>");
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
                    const targetId = args[1] ?? manager.getCurrentSessionId();
                    const formatArg = (args[2] ?? "md").toLowerCase();
                    if (formatArg !== "md" && formatArg !== "json" && formatArg !== "jsonl") {
                      if (dialog) {
                        await openSessionModal("", "✗ 导出格式仅支持 md / json / jsonl");
                      } else {
                        io.warn("导出格式仅支持 md / json / jsonl");
                      }
                      return;
                    }
                    const outPath =
                      args[3] ?? resolve(config.exportDir, `${targetId}.${formatArg}`);
                    const res = await manager.exportSession({
                      sessionId: targetId,
                      format: formatArg,
                      outputPath: outPath
                    });
                    if (dialog) {
                      await openSessionModal(
                        "",
                        `✓ 已导出会话 '${res.sessionId}' (${res.format}) -> ${res.outputPath}`
                      );
                    } else {
                      io.info(`已导出会话 '${res.sessionId}' (${res.format}) -> ${res.outputPath}`);
                    }
                    return;
                  }
                  case "delete":
                  case "del":
                  case "rm": {
                    const targetId = args[1];
                    if (!targetId) {
                      if (dialog) {
                        await openSessionModal("", "请选择要删除的会话并按 Del / 点击 [Del 删除]");
                      } else {
                        io.warn("用法: /session delete <sessionId>");
                      }
                      return;
                    }
                    if (targetId === manager.getCurrentSessionId()) {
                      if (dialog) {
                        openActiveDeleteConfirm(targetId, false);
                      } else if (args.includes("--yes") || args.includes("-y")) {
                        const res = await manager.deleteActiveSession!();
                        io.info(`已删除活跃会话 '${targetId}'，已切换到新会话 '${res.sessionId}'。`);
                      } else {
                        io.warn(
                          `删除当前活跃会话将清空所有状态并返回欢迎页，请加 --yes 确认: /session delete ${targetId} --yes`
                        );
                      }
                      return;
                    }
                    await manager.deleteSession(targetId);
                    if (dialog) {
                      await openSessionModal("", `✓ 已删除会话 '${targetId}'`);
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
                      openActiveDeleteConfirm(currentId, false);
                    } else if (args.includes("--yes") || args.includes("-y")) {
                      const res = await manager.deleteActiveSession!();
                      io.info(`已删除活跃会话 '${currentId}'，已切换到新会话 '${res.sessionId}'。`);
                    } else {
                      io.warn(
                        `删除当前活跃会话将清空所有状态并返回欢迎页，请加 --yes 确认: /session delete-active --yes`
                      );
                    }
                    return;
                  }
                  default: {
                    io.raw("");
                    io.raw("会话管理命令:");
                    io.raw("  /session list                        列出所有会话");
                    io.raw("  /session find <关键词>               查找匹配的会话");
                    io.raw("  /session switch <id>                 切换或新建会话");
                    io.raw("  /session fork [节点序号] [新ID]       从指定节点分叉出新会话");
                    io.raw("  /session export [id] [md|json|jsonl] [path]  导出会话");
                    io.raw("  /session delete <id>                 删除指定会话（活跃会话会弹窗确认）");
                    io.raw("  /session delete-active               删除当前活跃会话并重置欢迎页");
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
            description: "导出会话 (md/json/jsonl)",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "会话 ID，默认当前会话" },
                format: { type: "string", description: "导出格式: md / json / jsonl" },
                outputPath: { type: "string", description: "可选输出文件路径" }
              }
            },
            async execute(args) {
              const sessionId =
                typeof args["sessionId"] === "string" ? args["sessionId"] : undefined;
              const format =
                args["format"] === "md" || args["format"] === "json" || args["format"] === "jsonl"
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
            description: "在 sessions 目录新建一个包含唯一 ID 的 jsonl 会话文件并切换过去",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "可选，自定义唯一会话 ID（留空自动生成）" }
              }
            },
            async execute(args) {
              const sessionId = typeof args["sessionId"] === "string" ? args["sessionId"] : undefined;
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
            description: "切换或新建会话",
            parameters: {
              type: "object",
              properties: {
                sessionId: { type: "string", description: "目标会话 ID" }
              },
              required: ["sessionId"]
            },
            async execute(args) {
              const sessionId = typeof args["sessionId"] === "string" ? args["sessionId"] : "";
              const res = await manager.switchSession(sessionId);
              return JSON.stringify(res, null, 2);
            }
          })
        );

        disposers.push(
          tools.register({
            name: "session_fork",
            description: "从当前会话指定消息索引节点分叉出新会话 (Append-only) 并切换过去",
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
              const res = await manager.forkSession!({ upToIndex, newSessionId });
              return JSON.stringify(res, null, 2);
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
            async execute(args) {
              const sessionId = typeof args["sessionId"] === "string" ? args["sessionId"] : "";
              if (sessionId.trim() === manager.getCurrentSessionId() && dialog) {
                const confirmed = await new Promise<boolean>((resolveConfirm) => {
                  openActiveDeleteConfirm(sessionId.trim(), false, resolveConfirm);
                });
                return confirmed
                  ? `已确认删除当前活跃会话 '${sessionId.trim()}' 并重置为全新会话`
                  : `用户已取消删除当前活跃会话 '${sessionId.trim()}'`;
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
