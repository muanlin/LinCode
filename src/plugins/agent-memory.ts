/**
 * LinCode - 跨会话持久化项目记忆插件 (agent-memory)
 *
 * 将高价值事实、用户偏好、架构决策与项目约定持久化保存于 `<rootDir>/<workspaceStateDir>/memory/memories.jsonl`：
 * - 写入前经 createSecretRedactor 自动脱敏，杜绝密钥误写入长期记忆；
 * - 原子写盘并容错跳过损坏行；
 * - 零依赖中英文混合打分检索（词元 + 双字切分 + 标题加权 + 标签匹配 + 时间衰减）；
 * - 仅将 pinned 钉选记忆按预算静态注入上下文，避免膨胀 Prompt。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  CommandRegistryKey,
  MemoryServiceKey,
  ToolRegistryKey,
  type MemoryCategory,
  type MemoryRecord,
  type MemorySearchHit,
  type MemoryService
} from "../contracts/services.ts";
import { resolveSafeWritePath } from "../core/path-guard.ts";
import { createSecretRedactor } from "../tools/secret-redact.ts";

export interface AgentMemoryConfig {
  readonly rootDir: string;
  readonly workspaceStateDir: string;
  readonly maxEntries: number;
  readonly maxContentChars: number;
  readonly maxPromptChars: number;
}

const VALID_CATEGORIES = new Set<MemoryCategory>(["fact", "preference", "decision", "convention", "note"]);
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_CONTENT_CHARS = 4_000;
const DEFAULT_MAX_PROMPT_CHARS = 1_500;

function isMemoryRecord(raw: unknown): raw is MemoryRecord {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r["id"] === "string" &&
    typeof r["title"] === "string" &&
    typeof r["content"] === "string" &&
    typeof r["category"] === "string" &&
    VALID_CATEGORIES.has(r["category"] as MemoryCategory) &&
    Array.isArray(r["tags"]) &&
    typeof r["pinned"] === "boolean" &&
    typeof r["createdAt"] === "string" &&
    typeof r["updatedAt"] === "string"
  );
}

function tokenize(text: string): string[] {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  const cjk = lower.replace(/[^\u4e00-\u9fff]+/g, " ");
  for (const seg of cjk.split(/\s+/)) {
    if (!seg) continue;
    if (seg.length === 1) tokens.add(seg);
    for (let i = 0; i < seg.length - 1; i += 1) {
      tokens.add(seg.slice(i, i + 2));
    }
  }
  return [...tokens];
}

function scoreRecord(
  record: MemoryRecord,
  queryTokens: readonly string[],
  rawQuery: string,
  requiredTags: readonly string[]
): number {
  if (requiredTags.length > 0) {
    const tagSet = new Set(record.tags.map((t) => t.toLowerCase()));
    if (!requiredTags.every((t) => tagSet.has(t.toLowerCase()))) return 0;
  }
  if (!rawQuery.trim()) return record.pinned ? 10 : 1;

  const qLower = rawQuery.trim().toLowerCase();
  const titleLower = record.title.toLowerCase();
  const contentLower = record.content.toLowerCase();
  const tagsLower = record.tags.map((t) => t.toLowerCase());
  let score = 0;
  if (titleLower.includes(qLower)) score += 6;
  if (contentLower.includes(qLower)) score += 3;
  for (const tok of queryTokens) {
    if (titleLower.includes(tok)) score += 2.5;
    if (tagsLower.some((t) => t === tok || t.includes(tok))) score += 2;
    if (contentLower.includes(tok)) score += 1;
  }
  if (score <= 0) return 0;
  if (record.pinned) score *= 1.25;
  const ageDays = Math.max(0, (Date.now() - Date.parse(record.updatedAt)) / 86_400_000);
  const recencyBoost = Number.isFinite(ageDays) ? 1 / (1 + ageDays / 60) : 0.5;
  return Number((score + recencyBoost * 0.5).toFixed(4));
}

export function createAgentMemoryPlugin(workspaceDir?: string): PluginDefinition<AgentMemoryConfig> {
  return definePlugin({
    id: "agent-memory",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "持久化记忆",
    description: "跨会话保存与检索项目事实、架构决策、偏好与约定（写入自动脱敏）。",
    category: "tools",
    requires: [ToolRegistryKey],
    optionalRequires: [AgentInstructionRegistryKey, CommandRegistryKey],
    provides: [MemoryServiceKey],

    validateConfig(raw: unknown): AgentMemoryConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? resolve(r["rootDir"].trim())
          : resolve(workspaceDir ?? process.cwd());
      const workspaceStateDir = normalizeWorkspaceStateDir(
        typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined
      );
      const maxEntries =
        typeof r["maxEntries"] === "number" && Number.isInteger(r["maxEntries"]) && r["maxEntries"] >= 10
          ? r["maxEntries"]
          : DEFAULT_MAX_ENTRIES;
      const maxContentChars =
        typeof r["maxContentChars"] === "number" && Number.isInteger(r["maxContentChars"]) && r["maxContentChars"] >= 200
          ? r["maxContentChars"]
          : DEFAULT_MAX_CONTENT_CHARS;
      const maxPromptChars =
        typeof r["maxPromptChars"] === "number" && Number.isInteger(r["maxPromptChars"]) && r["maxPromptChars"] >= 200
          ? r["maxPromptChars"]
          : DEFAULT_MAX_PROMPT_CHARS;
      return { rootDir, workspaceStateDir, maxEntries, maxContentChars, maxPromptChars };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const redact = createSecretRedactor(process.env);
      const storeRelPath = join(config.workspaceStateDir, "memory", "memories.jsonl").replace(/\\/g, "/");
      let loaded = false;
      let writeQueue: Promise<void> = Promise.resolve();
      const records = new Map<string, MemoryRecord>();

      const ensureLoaded = async (): Promise<void> => {
        if (loaded) return;
        loaded = true;
        try {
          const absPath = await resolveSafeWritePath(config.rootDir, storeRelPath);
          const raw = await readFile(absPath, "utf-8");
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed: unknown = JSON.parse(trimmed);
              if (isMemoryRecord(parsed)) {
                records.set(parsed.id, parsed);
              }
            } catch {
              // 跳过损坏行
            }
          }
        } catch {
          // 首次尚无记忆文件
        }
      };

      const persist = async (): Promise<void> => {
        const snapshot = Array.from(records.values())
          .map((r) => JSON.stringify(r))
          .join("\n");
        const task = async (): Promise<void> => {
          const absPath = await resolveSafeWritePath(config.rootDir, storeRelPath);
          await mkdir(dirname(absPath), { recursive: true });
          const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(tmpPath, snapshot ? `${snapshot}\n` : "", "utf-8");
          await rename(tmpPath, absPath);
        };
        writeQueue = writeQueue.then(task, task);
        await writeQueue;
      };

      const service: MemoryService = {
        async search(query, options): Promise<readonly MemorySearchHit[]> {
          await ensureLoaded();
          const category = options?.category;
          const tags = options?.tags ?? [];
          const limit = Math.max(1, Math.min(50, options?.limit ?? 10));
          const tokens = tokenize(query);
          const hits: MemorySearchHit[] = [];
          for (const rec of records.values()) {
            if (category && rec.category !== category) continue;
            const score = scoreRecord(rec, tokens, query, tags);
            if (score > 0) hits.push({ record: rec, score });
          }
          hits.sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt));
          return hits.slice(0, limit);
        },
        async list(options): Promise<readonly MemoryRecord[]> {
          await ensureLoaded();
          const category = options?.category;
          const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
          return Array.from(records.values())
            .filter((r) => !category || r.category === category)
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, limit);
        },
        async save(input): Promise<MemoryRecord> {
          await ensureLoaded();
          const title = redact(input.title.trim());
          const content = redact(input.content.trim().slice(0, config.maxContentChars));
          if (!title) throw new Error("参数校验失败: title 必须是非空字符串");
          if (!content) throw new Error("参数校验失败: content 必须是非空字符串");
          const category: MemoryCategory =
            input.category && VALID_CATEGORIES.has(input.category) ? input.category : "note";
          const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 12);
          const now = new Date().toISOString();

          const existingById = input.id ? records.get(input.id.trim()) : undefined;
          const existingByTitle = !existingById
            ? Array.from(records.values()).find((r) => r.title.toLowerCase() === title.toLowerCase())
            : undefined;
          const prev = existingById ?? existingByTitle;

          if (!prev && records.size >= config.maxEntries) {
            const oldest = Array.from(records.values())
              .filter((r) => !r.pinned)
              .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))[0];
            if (!oldest) {
              throw new Error(`记忆容量已满 (${config.maxEntries} 条且全部为钉选)，请先删除部分记录`);
            }
            records.delete(oldest.id);
          }

          const record: MemoryRecord = {
            id: prev?.id ?? input.id?.trim() ?? `mem-${randomUUID().slice(0, 8)}`,
            title,
            content,
            category,
            tags,
            pinned: input.pinned ?? prev?.pinned ?? false,
            createdAt: prev?.createdAt ?? now,
            updatedAt: now
          };
          records.set(record.id, record);
          await persist();
          return record;
        },
        async remove(id): Promise<boolean> {
          await ensureLoaded();
          const deleted = records.delete(id.trim());
          if (deleted) await persist();
          return deleted;
        }
      };

      ctx.provide(MemoryServiceKey, service);

      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        ctx.onDispose(
          instructions.register({
            id: "agent-memory-pinned",
            placement: "static",
            async contribute() {
              await ensureLoaded();
              const pinned = Array.from(records.values())
                .filter((r) => r.pinned)
                .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              if (pinned.length === 0) return [];
              const header = "项目持久化记忆（钉选摘要，详情可调用 memory_search）：";
              const lines = [header];
              let used = header.length;
              for (const rec of pinned) {
                const body = rec.content.replace(/\s+/g, " ").slice(0, 160);
                const line = `- [${rec.category}] ${rec.title}: ${body}`;
                if (used + line.length + 1 > config.maxPromptChars) break;
                lines.push(line);
                used += line.length + 1;
              }
              return lines.length > 1 ? [lines.join("\n")] : [];
            }
          })
        );
      }

      ctx.onDispose(
        registry.register({
          name: "memory_search",
          description: "检索跨会话持久化项目记忆（事实、偏好、架构决策、约定），支持关键词、分类与标签过滤（只读）。",
          metadata: {
            readOnly: true,
            category: "tool",
            shortDescription: "检索持久化记忆",
            presentation: { visibility: "secondary", category: "search", label: "检索记忆", targetKeys: ["query"] }
          },
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索关键词" },
              category: { type: "string", enum: ["fact", "preference", "decision", "convention", "note"], description: "可选分类过滤" },
              tags: { type: "array", items: { type: "string" }, description: "可选标签过滤" },
              limit: { type: "number", description: "最多返回条数（默认 10，上限 50）" }
            },
            required: ["query"],
            additionalProperties: false
          },
          async execute(args) {
            const query = typeof args["query"] === "string" ? args["query"] : "";
            const category = typeof args["category"] === "string" && VALID_CATEGORIES.has(args["category"] as MemoryCategory)
              ? (args["category"] as MemoryCategory)
              : undefined;
            const tags = Array.isArray(args["tags"]) ? args["tags"].map(String) : undefined;
            const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
            const hits = await service.search(query, { category, tags, limit });
            if (hits.length === 0) return "(未找到匹配的持久化记忆)";
            return hits
              .map(
                (h) =>
                  `[${h.record.id}] (${h.record.category}${h.record.pinned ? ", pinned" : ""}) ${h.record.title}\n  ${h.record.content}${h.record.tags.length > 0 ? `\n  标签: ${h.record.tags.join(", ")}` : ""}`
              )
              .join("\n\n");
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "memory_list",
          description: "列举最近保存的跨会话项目记忆摘要（只读）。",
          metadata: {
            readOnly: true,
            category: "tool",
            shortDescription: "列举持久化记忆",
            presentation: { visibility: "secondary", category: "search", label: "列举记忆" }
          },
          parameters: {
            type: "object",
            properties: {
              category: { type: "string", enum: ["fact", "preference", "decision", "convention", "note"] },
              limit: { type: "number", description: "最多返回条数（默认 20）" }
            },
            additionalProperties: false
          },
          async execute(args) {
            const category = typeof args["category"] === "string" && VALID_CATEGORIES.has(args["category"] as MemoryCategory)
              ? (args["category"] as MemoryCategory)
              : undefined;
            const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
            const list = await service.list({ category, limit });
            if (list.length === 0) return "(暂无持久化记忆)";
            return list
              .map((r) => `- [${r.id}] (${r.category}${r.pinned ? ", pinned" : ""}) ${r.title}: ${r.content.replace(/\s+/g, " ").slice(0, 100)}`)
              .join("\n");
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "memory_save",
          description: "保存或更新跨会话项目记忆（自动按 id 或同标题幂等更新，写入前自动脱敏密钥）。",
          metadata: {
            readOnly: false,
            category: "tool",
            shortDescription: "保存持久化记忆",
            presentation: { visibility: "primary", category: "edit", label: "保存记忆", targetKeys: ["title"] }
          },
          parameters: {
            type: "object",
            properties: {
              id: { type: "string", description: "可选，指定更新的记忆 ID" },
              title: { type: "string", description: "简短标题" },
              content: { type: "string", description: "记忆正文" },
              category: { type: "string", enum: ["fact", "preference", "decision", "convention", "note"] },
              tags: { type: "array", items: { type: "string" } },
              pinned: { type: "boolean", description: "是否钉选进系统静态提示摘要，默认 false" }
            },
            required: ["title", "content"],
            additionalProperties: false
          },
          async execute(args) {
            const saved = await service.save({
              id: typeof args["id"] === "string" ? args["id"] : undefined,
              title: typeof args["title"] === "string" ? args["title"] : "",
              content: typeof args["content"] === "string" ? args["content"] : "",
              category: typeof args["category"] === "string" && VALID_CATEGORIES.has(args["category"] as MemoryCategory)
                ? (args["category"] as MemoryCategory)
                : undefined,
              tags: Array.isArray(args["tags"]) ? args["tags"].map(String) : undefined,
              pinned: typeof args["pinned"] === "boolean" ? args["pinned"] : undefined
            });
            return `已保存记忆 [${saved.id}] (${saved.category}${saved.pinned ? ", pinned" : ""}): ${saved.title}`;
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "memory_delete",
          description: "按 ID 删除一条过时的持久化记忆。",
          metadata: {
            readOnly: false,
            category: "tool",
            shortDescription: "删除持久化记忆",
            presentation: { visibility: "primary", category: "edit", label: "删除记忆", targetKeys: ["id"] }
          },
          parameters: {
            type: "object",
            properties: { id: { type: "string", description: "要删除的记忆 ID" } },
            required: ["id"],
            additionalProperties: false
          },
          async execute(args) {
            const id = typeof args["id"] === "string" ? args["id"].trim() : "";
            if (!id) throw new Error("参数校验失败: id 必须是非空字符串");
            const removed = await service.remove(id);
            return removed ? `已删除记忆 [${id}]。` : `未找到记忆 [${id}]。`;
          }
        })
      );

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/memory",
            description: "管理跨会话持久化项目记忆",
            usage: "/memory [list|search <query>|delete <id>]",
            async execute({ args, io }) {
              const sub = (args[0] ?? "list").toLowerCase();
              if (sub === "search") {
                const q = args.slice(1).join(" ").trim();
                const hits = await service.search(q);
                if (hits.length === 0) {
                  io.info("未找到匹配的记忆。");
                  return;
                }
                for (const h of hits) {
                  io.raw(`  [${h.record.id}] (${h.record.category}) ${h.record.title}`);
                }
                return;
              }
              if (sub === "delete" && args[1]) {
                const ok = await service.remove(args[1]);
                io.info(ok ? `已删除记忆 ${args[1]}` : `未找到记忆 ${args[1]}`);
                return;
              }
              const list = await service.list();
              if (list.length === 0) {
                io.info("当前暂无持久化记忆。");
                return;
              }
              for (const r of list) {
                io.raw(`  [${r.id}] (${r.category}${r.pinned ? ", pinned" : ""}) ${r.title}`);
              }
            }
          })
        );
      }

      ctx.onDispose(() => {
        records.clear();
      });
    }
  });
}
