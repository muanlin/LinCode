/**
 * LinCode - 官方文档读写与导出插件 (tool-document)
 *
 * 注册 3 个通用文档工具：
 * - `read_document` (readonly)：解析 `.docx` / `.xlsx` / `.pptx` / `.pdf` 及可选旧版 `.doc` / `.xls`；
 * - `export_document` (write + Rich Artifact)：生成 `.md` / `.html` / `.docx` / `.xlsx` / `.pdf`；
 * - `convert_document` (write + Rich Artifact)：在 Markdown / Office / PDF 之间转换。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { TaskPlanServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import {
  createConvertDocumentTool,
  createExportDocumentTool,
  createReadDocumentTool
} from "../tools/document.ts";

export interface DocumentToolPluginConfig {
  rootDir: string;
  allowOfficeCom: boolean;
  browserPath?: string | undefined;
  timeoutMs?: number | undefined;
}

export function createDocumentToolPlugin(): PluginDefinition<DocumentToolPluginConfig> {
  return {
    id: "tool-document",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey],

    validateConfig(raw: unknown): DocumentToolPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      const allowOfficeCom =
        typeof r["allowOfficeCom"] === "boolean" ? r["allowOfficeCom"] : true;
      const browserPath =
        typeof r["browserPath"] === "string" && r["browserPath"].trim() !== ""
          ? r["browserPath"].trim()
          : undefined;
      const timeoutMs =
        typeof r["timeoutMs"] === "number" && r["timeoutMs"] >= 1000
          ? r["timeoutMs"]
          : undefined;
      return {
        rootDir,
        allowOfficeCom,
        ...(browserPath !== undefined ? { browserPath } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const sharedOpts = {
        rootDir: config.rootDir,
        allowOfficeCom: config.allowOfficeCom,
        browserPath: config.browserPath,
        timeoutMs: config.timeoutMs,
        onFileWritten: taskPlan ? (change: Parameters<typeof taskPlan.recordFileChange>[0]) => taskPlan.recordFileChange(change) : undefined
      };

      ctx.onDispose(registry.register(createReadDocumentTool(sharedOpts)));
      ctx.onDispose(registry.register(createExportDocumentTool(sharedOpts)));
      ctx.onDispose(registry.register(createConvertDocumentTool(sharedOpts)));
    }
  };
}
