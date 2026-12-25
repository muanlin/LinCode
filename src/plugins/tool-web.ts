/**
 * LinCode - 联网工具插件 (tool-web: web_fetch / web_search)
 *
 * 提供网页抓取与网页搜索两个只读工具。是否需要用户确认由策略层决定：
 * web_search 直接放行，web_fetch 默认需确认（仅「全部放行」档位免确认）。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import { createWebFetchTool } from "../tools/web-fetch.ts";
import { createWebSearchTool, type WebSearchProvider } from "../tools/web-search.ts";

export interface WebToolsPluginConfig {
  /** web_fetch 默认请求超时（毫秒），默认 30000，上限 120000 */
  fetchTimeoutMs?: number | undefined;
  /** web_fetch 响应体大小上限（字节），默认 1 MiB，上限 8 MiB */
  maxResponseBytes?: number | undefined;
  /** 搜索后端：auto（默认，按已配置的密钥自动选择）| duckduckgo | tavily | brave | exa | searxng */
  searchProvider?: WebSearchProvider | undefined;
  /** 搜索默认返回条数，默认 5，上限 10 */
  searchMaxResults?: number | undefined;
  /** 搜索请求超时（毫秒），默认 20000 */
  searchTimeoutMs?: number | undefined;
  /** 自建 SearXNG 实例根地址，searchProvider 为 searxng 时必填 */
  searxngBaseUrl?: string | undefined;
}

const VALID_PROVIDERS = new Set<WebSearchProvider>(["auto", "duckduckgo", "tavily", "brave", "exa", "searxng"]);

function readPositiveInt(raw: unknown, fallback: number, max: number): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0
    ? Math.min(raw, max)
    : fallback;
}

export function createWebToolsPlugin(): PluginDefinition<WebToolsPluginConfig> {
  return {
    id: "tool-web",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): WebToolsPluginConfig {
      const record =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const providerRaw = record["searchProvider"];
      const provider =
        typeof providerRaw === "string" && VALID_PROVIDERS.has(providerRaw as WebSearchProvider)
          ? (providerRaw as WebSearchProvider)
          : "auto";
      const searxngBaseUrl =
        typeof record["searxngBaseUrl"] === "string" && record["searxngBaseUrl"].trim() !== ""
          ? record["searxngBaseUrl"].trim()
          : undefined;
      return {
        fetchTimeoutMs: readPositiveInt(record["fetchTimeoutMs"], 30_000, 120_000),
        maxResponseBytes: readPositiveInt(record["maxResponseBytes"], 1024 * 1024, 8 * 1024 * 1024),
        searchProvider: provider,
        searchMaxResults: readPositiveInt(record["searchMaxResults"], 5, 10),
        searchTimeoutMs: readPositiveInt(record["searchTimeoutMs"], 20_000, 120_000),
        ...(searxngBaseUrl !== undefined ? { searxngBaseUrl } : {})
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      ctx.onDispose(
        registry.register(
          createWebFetchTool({
            timeoutMs: config.fetchTimeoutMs,
            maxResponseBytes: config.maxResponseBytes
          })
        )
      );
      ctx.onDispose(
        registry.register(
          createWebSearchTool({
            provider: config.searchProvider,
            maxResults: config.searchMaxResults,
            timeoutMs: config.searchTimeoutMs,
            searxngBaseUrl: config.searxngBaseUrl
          })
        )
      );
    }
  };
}
