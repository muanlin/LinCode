/**
 * LinCode - 只读文件工具插件 (tool-files-read)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import {
  createCompareFilesTool,
  createFileInfoTool,
  createListFilesTool,
  createReadFileTool,
  createReadImageTool
} from "../tools/files-read.ts";

export interface FilesReadPluginConfig {
  rootDir: string;
  /** read_file 单页最多返回的字节数，默认 50 KiB */
  maxReadBytes?: number | undefined;
  /** read_file 单页最多返回的行数，默认 2000 */
  maxLines?: number | undefined;
}

/** read_file 上限的可配置范围：允许调大以适配生成代码，但不允许无限输出撑爆上下文 */
const HARD_MAX_READ_BYTES = 4 * 1024 * 1024;
const HARD_MAX_LINES = 100_000;

function readPositiveInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

export function createFilesReadToolPlugin(): PluginDefinition<FilesReadPluginConfig> {
  return {
    id: "tool-files-read",
    version: "1.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): FilesReadPluginConfig {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { rootDir: process.cwd() };
      }
      const record = raw as Record<string, unknown>;
      const rootDir =
        typeof record["rootDir"] === "string" && record["rootDir"].trim() !== ""
          ? record["rootDir"]
          : process.cwd();
      const maxReadBytes = readPositiveInt(record["maxReadBytes"]);
      const maxLines = readPositiveInt(record["maxLines"]);
      return {
        rootDir,
        ...(maxReadBytes !== undefined
          ? { maxReadBytes: Math.min(maxReadBytes, HARD_MAX_READ_BYTES) }
          : {}),
        ...(maxLines !== undefined ? { maxLines: Math.min(maxLines, HARD_MAX_LINES) } : {})
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      for (const createTool of [
        createListFilesTool,
        createFileInfoTool,
        createCompareFilesTool,
        createReadFileTool,
        createReadImageTool
      ]) {
        ctx.onDispose(registry.register(createTool(config)));
      }
    }
  };
}
