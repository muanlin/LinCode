/**
 * LinCode Official Plugin (tool-lsp) - LSP 代码诊断与符号跳转插件
 *
 * 提供两项只读代码智能工具（Plan / Build 模式均安全可用）：
 * - `lsp_diagnostics`：获取指定文件或工作区的实时类型/语法诊断（无 LSP 时对 TS 自动回退 `tsc --noEmit`）
 * - `lsp_symbol`：查询定义跳转 (`definition`)、全部引用 (`references`) 与类型悬停 (`hover`)
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { LspDiagnosticsServiceKey, ToolRegistryKey } from "../contracts/services.ts";
import { LspWorkspaceManager, type LspServerSpec } from "../tools/lsp-client.ts";

export interface ToolLspConfig {
  readonly servers?: readonly LspServerSpec[] | undefined;
}

export function createLspToolPlugin(workspaceDir?: string): PluginDefinition<ToolLspConfig> {
  return {
    id: "tool-lsp",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    provides: [LspDiagnosticsServiceKey],

    validateConfig(raw: unknown): ToolLspConfig {
      if (typeof raw !== "object" || raw === null) {
        return {};
      }
      const r = raw as Record<string, unknown>;
      if (!Array.isArray(r["servers"])) {
        return {};
      }
      const servers: LspServerSpec[] = [];
      for (const item of r["servers"]) {
        if (!item || typeof item !== "object") continue;
        const s = item as Record<string, unknown>;
        if (
          typeof s["id"] === "string" &&
          typeof s["command"] === "string" &&
          Array.isArray(s["args"]) &&
          Array.isArray(s["extensions"]) &&
          typeof s["languageId"] === "string"
        ) {
          servers.push({
            id: s["id"],
            command: s["command"],
            args: s["args"].map(String),
            extensions: s["extensions"].map(String),
            languageId: s["languageId"]
          });
        }
      }
      return { servers };
    },

    activate(ctx, config) {
      const tools = ctx.get(ToolRegistryKey);
      const manager = new LspWorkspaceManager(workspaceDir ?? process.cwd(), config.servers);
      ctx.onDispose(() => {
        manager.dispose();
      });

      ctx.provide(LspDiagnosticsServiceKey, {
        async checkFile(relPath, opts) {
          try {
            return await manager.getDiagnostics(relPath, {
              lspOnly: opts?.lspOnly ?? true,
              timeoutMs: opts?.timeoutMs ?? 1_500,
              signal: opts?.signal
            });
          } catch {
            return { source: "unavailable", diagnostics: [] };
          }
        }
      });

      ctx.onDispose(
        tools.register({
          name: "lsp_diagnostics",
          description:
            "获取指定文件（或整个 TypeScript 工作区）的实时类型与语法诊断错误；编辑代码后可快速验证是否存在编译/类型问题。",
          metadata: { readOnly: true },
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "可选，工作区相对文件路径；省略时检查整个 TypeScript 项目"
              }
            },
            additionalProperties: false
          },
          async execute(args: Record<string, unknown>): Promise<string> {
            const relPath = typeof args["path"] === "string" && args["path"].trim() !== ""
              ? args["path"].trim()
              : undefined;
            const res = await manager.getDiagnostics(relPath);
            if (res.source === "unavailable") {
              return res.note ?? "当前环境未检测到可用的 Language Server。";
            }
            if (res.diagnostics.length === 0) {
              return `[${res.source}${res.serverId ? `/${res.serverId}` : ""}] 未发现诊断错误 (${relPath ?? "workspace"})。`;
            }
            const lines = res.diagnostics.slice(0, 50).map((d) => {
              const code = d.code ? ` ${d.code}` : "";
              return `${d.path}:${d.line}:${d.column} [${d.severity}${code}] ${d.message}`;
            });
            const extra =
              res.diagnostics.length > 50
                ? `\n... 其余 ${res.diagnostics.length - 50} 条诊断已省略`
                : "";
            return `[${res.source}${res.serverId ? `/${res.serverId}` : ""}] 共发现 ${res.diagnostics.length} 条诊断：\n${lines.join("\n")}${extra}`;
          }
        })
      );

      ctx.onDispose(
        tools.register({
          name: "lsp_symbol",
          description:
            "通过 Language Server 查询指定代码位置的符号定义 (definition)、全部引用 (references) 或类型悬停说明 (hover)。行号与列号均为 1-based。",
          metadata: { readOnly: true },
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["definition", "references", "hover"],
                description: "查询动作：definition | references | hover"
              },
              path: { type: "string", description: "工作区相对文件路径" },
              line: { type: "integer", minimum: 1, description: "1-based 行号" },
              character: { type: "integer", minimum: 1, description: "1-based 列号" }
            },
            required: ["action", "path", "line", "character"],
            additionalProperties: false
          },
          async execute(args: Record<string, unknown>): Promise<string> {
            const action = args["action"];
            const path = args["path"];
            const line = args["line"];
            const character = args["character"];
            if (
              (action !== "definition" && action !== "references" && action !== "hover") ||
              typeof path !== "string" ||
              typeof line !== "number" ||
              typeof character !== "number"
            ) {
              throw new Error("参数校验失败：需要 action、path、line、character");
            }
            const res = await manager.querySymbol({ action, path, line, character });
            return res.text;
          }
        })
      );
    }
  };
}
