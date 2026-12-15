/**
 * LinCode - RAG 代码与文档检索插件 (rag-basic)
 *
 * 提供 RagServiceKey：基于零依赖 BM25 索引对工作区代码与文档进行相关性检索。
 * 注册只读工具 `rag_search`、`rag_reindex` 与斜杠命令 `/rag`。
 */

import { resolve } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  RagServiceKey,
  ToolRegistryKey,
  type RagIndexStats,
  type RagSearchHit,
  type RagSearchMode,
  type RagSearchOptions,
  type RagService,
  type SlashCommandContextData
} from "../contracts/services.ts";
import { HybridRagIndex } from "../rag/hybrid-index.ts";

export interface RagBasicPluginConfig {
  rootDir: string;
  maxFiles: number;
  maxFileBytes: number;
  chunkLines: number;
  overlapLines: number;
  defaultTopK: number;
  defaultMode: RagSearchMode;
}

function positiveInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function parseSearchMode(raw: unknown, fallback: RagSearchMode): RagSearchMode {
  return raw === "hybrid" || raw === "bm25" || raw === "vector" ? raw : fallback;
}

export function createRagBasicPlugin(): PluginDefinition<RagBasicPluginConfig> {
  return {
    id: "rag-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [CommandRegistryKey],
    provides: [RagServiceKey],

    validateConfig(raw: unknown): RagBasicPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? resolve(r["rootDir"])
          : process.cwd();
      return {
        rootDir,
        maxFiles: positiveInt(r["maxFiles"], 600),
        maxFileBytes: positiveInt(r["maxFileBytes"], 256 * 1024),
        chunkLines: positiveInt(r["chunkLines"], 40),
        overlapLines: positiveInt(r["overlapLines"], 8),
        defaultTopK: positiveInt(r["defaultTopK"], 5),
        defaultMode: parseSearchMode(r["defaultMode"], "hybrid")
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const commands = ctx.getOptional(CommandRegistryKey);

      const index = new HybridRagIndex({
        rootDir: config.rootDir,
        maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes,
        chunkLines: config.chunkLines,
        overlapLines: config.overlapLines
      });

      let initialized = false;
      let indexingPromise: Promise<RagIndexStats> | undefined;

      const ensureIndexed = async (): Promise<RagIndexStats> => {
        if (initialized) {
          return index.getStats();
        }
        if (!indexingPromise) {
          indexingPromise = index
            .rebuild()
            .then((stats) => {
              initialized = true;
              return stats;
            })
            .finally(() => {
              indexingPromise = undefined;
            });
        }
        return await indexingPromise;
      };

      const service: RagService = {
        async search(query: string, options?: RagSearchOptions): Promise<RagSearchHit[]> {
          await ensureIndexed();
          return index.search(query, {
            topK: options?.topK ?? config.defaultTopK,
            pathPrefix: options?.pathPrefix,
            maxSnippetChars: options?.maxSnippetChars,
            mode: options?.mode ?? config.defaultMode
          });
        },
        async reindex(): Promise<RagIndexStats> {
          initialized = false;
          indexingPromise = undefined;
          return await ensureIndexed();
        },
        getStats(): RagIndexStats {
          return index.getStats();
        }
      };

      ctx.provide(RagServiceKey, service);

      ctx.onDispose(
        registry.register({
          name: "rag_search",
          description:
            "使用混合检索（BM25 + 向量相似度 + RRF 融合）检索工作区代码与文档片段，返回最相关的文件路径、行号范围与摘录。",
          metadata: { readOnly: true, category: "tool", shortDescription: "混合检索工作区代码与文档" },
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "检索关键词或自然语言问题" },
              topK: { type: "number", description: "返回最相关片段数量（默认 5，上限 20）" },
              pathPrefix: { type: "string", description: "可选路径前缀过滤，如 src/plugins/" },
              maxSnippetChars: { type: "number", description: "单条片段最大字符数（默认 800）" },
              mode: {
                type: "string",
                enum: ["hybrid", "bm25", "vector"],
                description: "检索模式：hybrid（默认融合）/ bm25（词法）/ vector（语义向量）"
              }
            },
            required: ["query"],
            additionalProperties: false
          },
          async execute(args) {
            const query = args["query"];
            if (typeof query !== "string" || query.trim() === "") {
              throw new Error("rag_search 参数 query 必须是非空字符串");
            }
            const topK = typeof args["topK"] === "number" ? args["topK"] : undefined;
            const pathPrefix =
              typeof args["pathPrefix"] === "string" ? args["pathPrefix"] : undefined;
            const maxSnippetChars =
              typeof args["maxSnippetChars"] === "number" ? args["maxSnippetChars"] : undefined;
            const mode = parseSearchMode(args["mode"], config.defaultMode);

            const hits = await service.search(query, {
              topK,
              pathPrefix,
              maxSnippetChars,
              mode
            });
            return JSON.stringify(
              {
                query,
                mode,
                stats: service.getStats(),
                hits
              },
              null,
              2
            );
          }
        })
      );

      ctx.onDispose(
        registry.register({
          name: "rag_reindex",
          description: "重建当前工作区的 RAG 代码与文档 BM25 检索索引并返回统计信息。",
          parameters: {
            type: "object",
            properties: {},
            required: [],
            additionalProperties: false
          },
          async execute() {
            const stats = await service.reindex();
            return JSON.stringify(stats, null, 2);
          }
        })
      );

      if (commands) {
        const handleRagCommand = async (cmdCtx: SlashCommandContextData): Promise<void> => {
          const { args, io } = cmdCtx;
          const sub = args[0]?.toLowerCase();
          if (!sub || sub === "stats") {
            const stats = index.getStats();
            io.info(
              `RAG 索引统计: files=${stats.fileCount}, chunks=${stats.chunkCount}, root=${stats.rootDir}`
            );
            return;
          }
          if (sub === "reindex") {
            const stats = await service.reindex();
            io.info(`RAG 索引已重建: files=${stats.fileCount}, chunks=${stats.chunkCount}`);
            return;
          }
          const query = args.join(" ");
          const hits = await service.search(query);
          if (hits.length === 0) {
            io.info(`未找到与 '${query}' 相关的代码或文档片段。`);
            return;
          }
          for (const hit of hits) {
            io.info(`[${hit.score}] ${hit.path}:${hit.startLine}-${hit.endLine}`);
          }
        };

        ctx.onDispose(
          commands.register({
            name: "/rag",
            description: "检索工作区代码与文档",
            usage: "/rag <关键词|子命令>",
            execute: handleRagCommand
          })
        );
      }
    }
  };
}
