/**
 * LinCode - 内置核心工具插件集合 (builtin-tools)
 *
 * 将原本分散在 9 个薄包装文件中的内置工具插件合并为单一模块，
 * 共享配置解析助手，既保留原有插件 ID 工厂以兼容全部配置与测试，
 * 也提供统一的 createBuiltinToolsPlugin() 一键装配核心编码工具集。
 */

import { join } from "node:path";
import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  LspDiagnosticsServiceKey,
  SandboxServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey,
  type QuestionOptionItem,
  type QuestionPromptItem,
  type QuestionUiEvent
} from "../contracts/services.ts";
import { createCompareFilesTool, createFileInfoTool, createListFilesTool, createReadFileTool, createReadImageTool } from "../tools/files-read.ts";
import { createEditFileTool } from "../tools/files-edit.ts";
import { createApplyPatchTool } from "../tools/apply-patch.ts";
import { createDirectoryTool, createTransferFileTool, createWriteFileTool, type FilesWriteOptions } from "../tools/files-write.ts";
import { createDeletePathTool } from "../tools/files-delete.ts";
import { createConvertDocumentTool, createExportDocumentTool, createReadDocumentTool } from "../tools/document.ts";
import { createGlobTool, createGrepTool } from "../tools/code-search.ts";
import { LspWorkspaceManager, type LspServerSpec } from "../tools/lsp-client.ts";
import { createWebFetchTool } from "../tools/web-fetch.ts";
import { createWebSearchTool, type WebSearchProvider } from "../tools/web-search.ts";
import { createJobOutputTool, createKillJobTool, createListJobsTool, createShellExecTool, createWaitForJobTool } from "../tools/shell-exec.ts";
import { ShellJobRegistry, type ShellJob } from "../tools/shell-jobs.ts";
import { parsePostEditDiagnosticsMode, type PostEditDiagnosticsMode } from "../tools/post-edit-diagnostics.ts";
import { requestUiResponse } from "../ui/request-response.ts";

// --- 共享配置解析助手 ---
const asRec = (raw: unknown): Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
const readRoot = (r: Record<string, unknown>): string =>
  typeof r["rootDir"] === "string" && r["rootDir"].trim() !== "" ? r["rootDir"] : process.cwd();
const readStateDir = (r: Record<string, unknown>): string | undefined =>
  typeof r["workspaceStateDir"] === "string" && r["workspaceStateDir"].trim() !== "" ? r["workspaceStateDir"].trim() : undefined;
const readPosInt = (raw: unknown, max: number): number | undefined =>
  typeof raw === "number" && Number.isInteger(raw) && raw > 0 ? Math.min(raw, max) : undefined;
const readPosNum = (raw: unknown, field: string): number | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) throw new Error(`配置格式非法: tool-shell.${field} 必须是正数`);
  return raw;
};

// --- 1. files-read ---
export interface FilesReadPluginConfig { rootDir: string; maxReadBytes?: number | undefined; maxLines?: number | undefined; }
export function createFilesReadToolPlugin(): PluginDefinition<FilesReadPluginConfig> {
  return {
    id: "tool-files-read", version: "1.1.0", apiVersion: PLUGIN_API_VERSION, requires: [ToolRegistryKey],
    validateConfig(raw) {
      const r = asRec(raw);
      const maxReadBytes = readPosInt(r["maxReadBytes"], 4 * 1024 * 1024);
      const maxLines = readPosInt(r["maxLines"], 100_000);
      return { rootDir: readRoot(r), ...(maxReadBytes ? { maxReadBytes } : {}), ...(maxLines ? { maxLines } : {}) };
    },
    activate(ctx, config) {
      const reg = ctx.get(ToolRegistryKey);
      for (const mk of [createListFilesTool, createFileInfoTool, createCompareFilesTool, createReadFileTool, createReadImageTool]) {
        ctx.onDispose(reg.register(mk(config)));
      }
    }
  };
}

// --- 2. files-edit ---
export interface FilesEditPluginConfig { rootDir: string; workspaceStateDir?: string | undefined; postEditDiagnostics?: PostEditDiagnosticsMode | undefined; }
export function createFilesEditToolPlugin(): PluginDefinition<FilesEditPluginConfig> {
  return {
    id: "tool-files-edit", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey], optionalRequires: [TaskPlanServiceKey, LspDiagnosticsServiceKey],
    validateConfig(raw) {
      const r = asRec(raw);
      return { rootDir: readRoot(r), workspaceStateDir: normalizeWorkspaceStateDir(readStateDir(r)), postEditDiagnostics: parsePostEditDiagnosticsMode(r["postEditDiagnostics"]) };
    },
    activate(ctx, config) {
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const reg = ctx.get(ToolRegistryKey);
      ctx.onDispose(reg.register(createEditFileTool({
        ...config, lspDiagnostics: ctx.getOptional(LspDiagnosticsServiceKey),
        onFileEdited: taskPlan ? (c) => taskPlan.recordFileChange(c) : undefined
      })));
      ctx.onDispose(reg.register(createApplyPatchTool({
        rootDir: config.rootDir,
        onFilePatched: taskPlan
          ? (c) => taskPlan.recordFileChange({
              path: c.path,
              kind: c.operation === "create" ? "create" : c.operation === "delete" ? "delete" : "edit",
              addedLines: 0,
              removedLines: 0,
              diffLines: [c.summary ?? `apply_patch ${c.operation} ${c.path}`]
            })
          : undefined
      })));
    }
  };
}

// --- 3. files-write ---
const WRITE_TOOLS = ["write_file", "create_directory", "copy_file", "move_file"];
export interface FilesWritePluginConfig { enabledTools?: string[] | undefined; rootDir: string; workspaceStateDir?: string | undefined; postEditDiagnostics?: PostEditDiagnosticsMode | undefined; }
export function createFilesWriteToolPlugin(): PluginDefinition<FilesWritePluginConfig> {
  return {
    id: "tool-files-write", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey], optionalRequires: [TaskPlanServiceKey, LspDiagnosticsServiceKey],
    validateConfig(raw) {
      const r = asRec(raw);
      const enabledTools = r["enabledTools"];
      if (enabledTools !== undefined && (!Array.isArray(enabledTools) || enabledTools.some((n) => !WRITE_TOOLS.includes(n)) || new Set(enabledTools).size !== enabledTools.length)) {
        throw new Error("tool-files-write.enabledTools 必须是不重复的内置写工具名数组");
      }
      return { rootDir: readRoot(r), workspaceStateDir: normalizeWorkspaceStateDir(readStateDir(r)), postEditDiagnostics: parsePostEditDiagnosticsMode(r["postEditDiagnostics"]), enabledTools: enabledTools as string[] | undefined };
    },
    activate(ctx, config) {
      const reg = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const opts: FilesWriteOptions = { ...config, lspDiagnostics: ctx.getOptional(LspDiagnosticsServiceKey), onFileWritten: taskPlan ? (c) => taskPlan.recordFileChange(c) : undefined };
      for (const t of [createWriteFileTool(opts), createDirectoryTool(opts), createTransferFileTool("copy_file", opts), createTransferFileTool("move_file", opts)]) {
        if (!config.enabledTools || config.enabledTools.includes(t.name)) ctx.onDispose(reg.register(t));
      }
    }
  };
}

// --- 4. files-delete ---
export interface FilesDeletePluginConfig { rootDir: string; }
export function createFilesDeleteToolPlugin(): PluginDefinition<FilesDeletePluginConfig> {
  return {
    id: "tool-files-delete", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey], optionalRequires: [TaskPlanServiceKey],
    validateConfig: (raw) => ({ rootDir: readRoot(asRec(raw)) }),
    activate(ctx, config) {
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      ctx.onDispose(ctx.get(ToolRegistryKey).register(createDeletePathTool({
        rootDir: config.rootDir, onFileDeleted: taskPlan ? (c) => taskPlan.recordFileChange(c) : undefined
      })));
    }
  };
}

// --- 5. code-search ---
export interface CodeSearchPluginConfig { rootDir: string; workspaceStateDir?: string | undefined; backend?: "auto" | "rg" | "js" | undefined; }
export function createCodeSearchToolPlugin(): PluginDefinition<CodeSearchPluginConfig> {
  return {
    id: "tool-code-search", version: "1.0.0", apiVersion: PLUGIN_API_VERSION, requires: [ToolRegistryKey],
    validateConfig(raw) {
      const r = asRec(raw);
      const b = r["backend"];
      if (b !== undefined && b !== "auto" && b !== "rg" && b !== "js") throw new Error("配置格式非法: tool-code-search.backend 仅支持 'auto' | 'rg' | 'js'");
      return { rootDir: readRoot(r), workspaceStateDir: readStateDir(r), backend: b };
    },
    activate(ctx, config) {
      const reg = ctx.get(ToolRegistryKey);
      ctx.onDispose(reg.register(createGlobTool(config)));
      ctx.onDispose(reg.register(createGrepTool(config)));
    }
  };
}

// --- 6. lsp ---
export interface ToolLspConfig { readonly servers?: readonly LspServerSpec[] | undefined; }
export function createLspToolPlugin(workspaceDir?: string): PluginDefinition<ToolLspConfig> {
  return {
    id: "tool-lsp", version: "1.0.0", apiVersion: PLUGIN_API_VERSION, requires: [ToolRegistryKey], provides: [LspDiagnosticsServiceKey],
    validateConfig(raw) {
      const list = asRec(raw)["servers"];
      if (!Array.isArray(list)) return {};
      const servers: LspServerSpec[] = [];
      for (const item of list) {
        const s = asRec(item);
        if (typeof s["id"] === "string" && typeof s["command"] === "string" && Array.isArray(s["args"]) && Array.isArray(s["extensions"]) && typeof s["languageId"] === "string") {
          servers.push({ id: s["id"], command: s["command"], args: s["args"].map(String), extensions: s["extensions"].map(String), languageId: s["languageId"] });
        }
      }
      return { servers };
    },
    activate(ctx, config) {
      const tools = ctx.get(ToolRegistryKey);
      const manager = new LspWorkspaceManager(workspaceDir ?? process.cwd(), config.servers);
      ctx.onDispose(() => manager.dispose());
      ctx.provide(LspDiagnosticsServiceKey, {
        async checkFile(relPath, opts) {
          try { return await manager.getDiagnostics(relPath, { lspOnly: opts?.lspOnly ?? true, timeoutMs: opts?.timeoutMs ?? 1_500, signal: opts?.signal }); }
          catch { return { source: "unavailable", diagnostics: [] }; }
        }
      });
      ctx.onDispose(tools.register({
        name: "lsp_diagnostics",
        description: "获取指定文件（或整个 TypeScript 工作区）的实时类型与语法诊断错误；编辑代码后可快速验证是否存在编译/类型问题。",
        metadata: { readOnly: true },
        parameters: { type: "object", properties: { path: { type: "string", description: "可选，工作区相对文件路径；省略时检查整个 TypeScript 项目" } }, additionalProperties: false },
        async execute(args) {
          const relPath = typeof args["path"] === "string" && args["path"].trim() ? args["path"].trim() : undefined;
          const res = await manager.getDiagnostics(relPath);
          if (res.source === "unavailable") return res.note ?? "当前环境未检测到可用的 Language Server。";
          if (res.diagnostics.length === 0) return `[${res.source}${res.serverId ? `/${res.serverId}` : ""}] 未发现诊断错误 (${relPath ?? "workspace"})。`;
          const lines = res.diagnostics.slice(0, 50).map((d) => `${d.path}:${d.line}:${d.column} [${d.severity}${d.code ? ` ${d.code}` : ""}] ${d.message}`);
          return `[${res.source}${res.serverId ? `/${res.serverId}` : ""}] 共发现 ${res.diagnostics.length} 条诊断：\n${lines.join("\n")}${res.diagnostics.length > 50 ? `\n... 其余 ${res.diagnostics.length - 50} 条诊断已省略` : ""}`;
        }
      }));
      ctx.onDispose(tools.register({
        name: "lsp_symbol",
        description: "通过 Language Server 查询指定代码位置的符号定义 (definition)、全部引用 (references) 或类型悬停说明 (hover)。行号与列号均为 1-based。",
        metadata: { readOnly: true },
        parameters: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["definition", "references", "hover"], description: "查询动作：definition | references | hover" },
            path: { type: "string", description: "工作区相对文件路径" },
            line: { type: "integer", minimum: 1, description: "1-based 行号" },
            character: { type: "integer", minimum: 1, description: "1-based 列号" }
          },
          required: ["action", "path", "line", "character"],
          additionalProperties: false
        },
        async execute(args) {
          const { action, path, line, character } = args;
          if ((action !== "definition" && action !== "references" && action !== "hover") || typeof path !== "string" || typeof line !== "number" || typeof character !== "number") {
            throw new Error("参数校验失败：需要 action、path、line、character");
          }
          return (await manager.querySymbol({ action, path, line, character })).text;
        }
      }));
    }
  };
}

// --- 7. web ---
const VALID_SEARCH_PROVIDERS = new Set<WebSearchProvider>(["auto", "duckduckgo", "tavily", "brave", "exa", "searxng"]);
export interface WebToolsPluginConfig { fetchTimeoutMs?: number | undefined; maxResponseBytes?: number | undefined; searchProvider?: WebSearchProvider | undefined; searchMaxResults?: number | undefined; searchTimeoutMs?: number | undefined; searxngBaseUrl?: string | undefined; }
export function createWebToolsPlugin(): PluginDefinition<WebToolsPluginConfig> {
  return {
    id: "tool-web", version: "1.0.0", apiVersion: PLUGIN_API_VERSION, requires: [ToolRegistryKey],
    validateConfig(raw) {
      const r = asRec(raw);
      const p = r["searchProvider"];
      const searxngBaseUrl = typeof r["searxngBaseUrl"] === "string" && r["searxngBaseUrl"].trim() ? r["searxngBaseUrl"].trim() : undefined;
      return {
        fetchTimeoutMs: readPosInt(r["fetchTimeoutMs"], 120_000) ?? 30_000,
        maxResponseBytes: readPosInt(r["maxResponseBytes"], 8 * 1024 * 1024) ?? 1024 * 1024,
        searchProvider: typeof p === "string" && VALID_SEARCH_PROVIDERS.has(p as WebSearchProvider) ? (p as WebSearchProvider) : "auto",
        searchMaxResults: readPosInt(r["searchMaxResults"], 10) ?? 5,
        searchTimeoutMs: readPosInt(r["searchTimeoutMs"], 120_000) ?? 20_000,
        ...(searxngBaseUrl !== undefined ? { searxngBaseUrl } : {})
      };
    },
    activate(ctx, c) {
      const reg = ctx.get(ToolRegistryKey);
      ctx.onDispose(reg.register(createWebFetchTool({ timeoutMs: c.fetchTimeoutMs, maxResponseBytes: c.maxResponseBytes })));
      ctx.onDispose(reg.register(createWebSearchTool({ provider: c.searchProvider, maxResults: c.searchMaxResults, timeoutMs: c.searchTimeoutMs, searxngBaseUrl: c.searxngBaseUrl })));
    }
  };
}

// --- 8. shell ---
export interface ShellToolPluginConfig { rootDir: string; workspaceStateDir?: string | undefined; defaultTimeoutMs?: number | undefined; maxTimeoutMs?: number | undefined; maxOutputBytes?: number | undefined; timeoutBehavior: "background" | "kill"; maxBackgroundJobs: number; backgroundLogDir: string | false; }
export function createShellToolPlugin(): PluginDefinition<ShellToolPluginConfig> {
  return {
    id: "tool-shell", version: "1.1.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey], optionalRequires: [SandboxServiceKey, AgentInstructionRegistryKey],
    validateConfig(raw) {
      const r = asRec(raw);
      const rootDir = readRoot(r);
      const workspaceStateDir = readStateDir(r) ?? ".lincode";
      const timeoutBehavior = r["timeoutBehavior"] ?? "background";
      if (timeoutBehavior !== "background" && timeoutBehavior !== "kill") throw new Error("配置格式非法: tool-shell.timeoutBehavior 必须是 background 或 kill");
      const maxJobsRaw = r["maxBackgroundJobs"];
      if (maxJobsRaw !== undefined && (typeof maxJobsRaw !== "number" || !Number.isInteger(maxJobsRaw) || maxJobsRaw < 1 || maxJobsRaw > 32)) {
        throw new Error("配置格式非法: tool-shell.maxBackgroundJobs 必须是 1–32 的整数");
      }
      const logDirRaw = r["backgroundLogDir"];
      if (logDirRaw !== undefined && logDirRaw !== false && (typeof logDirRaw !== "string" || logDirRaw.trim() === "")) {
        throw new Error("配置格式非法: tool-shell.backgroundLogDir 必须是非空字符串或 false");
      }
      return {
        rootDir, workspaceStateDir, timeoutBehavior,
        defaultTimeoutMs: readPosNum(r["defaultTimeoutMs"], "defaultTimeoutMs"),
        maxTimeoutMs: readPosNum(r["maxTimeoutMs"], "maxTimeoutMs"),
        maxOutputBytes: readPosNum(r["maxOutputBytes"], "maxOutputBytes"),
        maxBackgroundJobs: typeof maxJobsRaw === "number" ? maxJobsRaw : 8,
        backgroundLogDir: logDirRaw === false ? false : typeof logDirRaw === "string" ? logDirRaw : join(rootDir, workspaceStateDir, "jobs")
      };
    },
    activate(ctx, config) {
      const reg = ctx.get(ToolRegistryKey);
      const jobs = new ShellJobRegistry({ maxJobs: config.maxBackgroundJobs, logDir: config.backgroundLogDir === false ? undefined : config.backgroundLogDir });
      ctx.onDispose(reg.register(createShellExecTool({ ...config, sandbox: ctx.getOptional(SandboxServiceKey), jobs })));
      if (config.timeoutBehavior !== "kill") {
        ctx.onDispose(reg.register(createJobOutputTool({ jobs, maxOutputBytes: config.maxOutputBytes })));
        ctx.onDispose(reg.register(createWaitForJobTool({ jobs })));
        ctx.onDispose(reg.register(createListJobsTool({ jobs })));
        ctx.onDispose(reg.register(createKillJobTool({ jobs })));
      }
      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        const notices: string[] = [];
        ctx.onDispose(jobs.onFinished((job: ShellJob) => {
          const st = job.status === "completed" ? "已完成" : job.status === "terminated" ? "已被终止" : "执行失败";
          notices.push(`[后台任务结束] ${job.id}（命令：${job.command}）${st}${job.exitCode !== undefined ? `，退出码 ${job.exitCode}` : ""}${job.error ? `，错误：${job.error}` : ""}${job.logPath ? `，完整输出见 ${job.logPath}` : ""}。可用 job_output 查看输出后继续后续步骤。`);
        }));
        ctx.onDispose(instructions.register({ id: "tool-shell-background-jobs", contribute: () => notices.splice(0, notices.length) }));
      }
      ctx.onDispose(() => { void jobs.dispose(); });
    }
  };
}

// --- 9. question ---
const CUSTOM_OPTION_LABELS = new Set(["自定义", "自定义输入", "自定义答案", "其他", "其它", "custom", "other", "type your own answer"]);
function parseQuestionItems(args: Record<string, unknown>): QuestionPromptItem[] {
  const rawList = Array.isArray(args["questions"]) ? args["questions"] : typeof args["question"] === "string" ? [args] : undefined;
  if (!rawList || rawList.length === 0) throw new Error("参数校验失败: questions 必须是非空数组（或提供 question 字符串）");
  return rawList.map((item) => {
    if (typeof item !== "object" || item === null) throw new Error("参数校验失败: questions 中的每一项必须是对象");
    const rec = item as Record<string, unknown>;
    const q = rec["question"];
    if (typeof q !== "string" || q.trim() === "") throw new Error("参数校验失败: question 必须是非空字符串");
    const options: QuestionOptionItem[] = [];
    const seen = new Set<string>();
    let sawCustom = false;
    if (rec["options"] !== undefined) {
      if (!Array.isArray(rec["options"])) throw new Error("参数校验失败: options 必须是数组");
      for (const opt of rec["options"]) {
        const oRec = typeof opt === "object" && opt !== null ? (opt as Record<string, unknown>) : undefined;
        const label = typeof opt === "string" ? opt.trim() : typeof oRec?.["label"] === "string" ? oRec["label"].trim() : "";
        const description = typeof oRec?.["description"] === "string" && oRec["description"].trim() ? oRec["description"].trim() : undefined;
        if (!label) throw new Error("参数校验失败: options 中的每一项必须包含非空 label");
        const norm = label.toLowerCase();
        if (CUSTOM_OPTION_LABELS.has(norm)) { sawCustom = true; continue; }
        if (seen.has(norm)) continue;
        seen.add(norm);
        options.push({ label, description });
      }
    }
    return {
      question: q.trim(),
      header: typeof rec["header"] === "string" ? rec["header"].trim() : undefined,
      options,
      multiple: typeof rec["multiple"] === "boolean" ? rec["multiple"] : false,
      allowCustom: options.length === 0 || sawCustom ? true : typeof rec["allowCustom"] === "boolean" ? rec["allowCustom"] : true
    };
  });
}

export function createQuestionToolPlugin(): PluginDefinition {
  return {
    id: "tool-question", version: "1.0.0", apiVersion: PLUGIN_API_VERSION, requires: [ToolRegistryKey],
    activate(ctx) {
      ctx.onDispose(ctx.get(ToolRegistryKey).register({
        name: "question", interactive: true,
        description: "向用户发起结构化单选/多选或自定义文本提问（如确认方案、偏好或补充信息），在底部输入区展示选项并等待用户作答。",
        parameters: {
          type: "object",
          properties: {
            questions: {
              type: "array", description: "要向用户提出的问题列表",
              items: {
                type: "object",
                properties: {
                  question: { type: "string", description: "完整问题文本" },
                  header: { type: "string", description: "简短标题标签（可选）" },
                  multiple: { type: "boolean", description: "是否允许多选，默认 false" },
                  allowCustom: { type: "boolean", description: "是否允许自定义输入，默认 true" },
                  options: {
                    type: "array", description: "必须提供 2-4 个具体可选答案供用户选择（无需包含“自定义/其他”，系统会自动追加 Type your own answer）",
                    items: { type: "object", properties: { label: { type: "string", description: "简短选项名称（1-5 词）" }, description: { type: "string", description: "选项下方展示的简短说明或注释（建议填写）" } }, required: ["label"] }
                  }
                },
                required: ["question", "options"]
              }
            }
          },
          required: ["questions"], additionalProperties: true
        },
        async execute(args, signal) {
          const questions = parseQuestionItems(args);
          if (signal?.aborted || ctx.signal.aborted) return "用户取消了提问（执行已中止）。";
          const reqSig = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
          const answers = await requestUiResponse<string[][] | null>(null, reqSig, (respond, claim) =>
            ctx.emit<QuestionUiEvent>("ui:question:request", { request: { questions }, signal: reqSig, respond, claim })
          );
          if (!answers) return "用户取消了提问（Esc 关闭），未提供回答。请勿重复强制弹窗，可直接询问或按默认方案说明。";
          return `# Questions\n\n${questions.map((q, i) => `${q.question}\n${(answers[i] ?? []).join(", ") || "(未选择)"}`).join("\n\n")}`;
        }
      }));
    }
  };
}

// --- 10. document (OOXML / PDF / Text 原厂文档工具) ---
export interface DocumentToolPluginConfig { rootDir: string; workspaceStateDir?: string | undefined; }
export function createDocumentToolPlugin(): PluginDefinition<DocumentToolPluginConfig> {
  return {
    id: "tool-document", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey], optionalRequires: [TaskPlanServiceKey],
    validateConfig(raw) {
      const r = asRec(raw);
      return { rootDir: readRoot(r), workspaceStateDir: normalizeWorkspaceStateDir(readStateDir(r)) };
    },
    activate(ctx, config) {
      const reg = ctx.get(ToolRegistryKey);
      const taskPlan = ctx.getOptional(TaskPlanServiceKey);
      const opts = {
        rootDir: config.rootDir,
        workspaceStateDir: config.workspaceStateDir,
        onFileWritten: taskPlan ? (c: Parameters<typeof taskPlan.recordFileChange>[0]) => taskPlan.recordFileChange(c) : undefined
      };
      for (const mk of [createReadDocumentTool, createExportDocumentTool, createConvertDocumentTool]) {
        ctx.onDispose(reg.register(mk(opts)));
      }
    }
  };
}

// --- 统一组合入口（可选单插件挂载全部核心工具） ---
export function createBuiltinToolsPlugin(workspaceDir?: string): PluginDefinition<Record<string, unknown>> {
  const subs = [
    createFilesReadToolPlugin(), createFilesEditToolPlugin(), createFilesWriteToolPlugin(),
    createFilesDeleteToolPlugin(), createCodeSearchToolPlugin(), createLspToolPlugin(workspaceDir),
    createWebToolsPlugin(), createShellToolPlugin(), createQuestionToolPlugin(), createDocumentToolPlugin()
  ] as PluginDefinition<unknown>[];
  return {
    id: "builtin-tools", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [TaskPlanServiceKey, SandboxServiceKey, AgentInstructionRegistryKey],
    provides: [LspDiagnosticsServiceKey],
    validateConfig: (raw) => asRec(raw),
    async activate(ctx, config) {
      for (const sub of subs) {
        const subCfg = sub.validateConfig ? sub.validateConfig(config) : config;
        await sub.activate(ctx, subCfg);
      }
    }
  };
}
