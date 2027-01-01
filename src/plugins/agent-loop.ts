/**
 * LinCode - Agent 循环插件 (agent-loop)
 *
 * 仅依赖契约 (ModelProviderKey, ToolRegistryKey, ToolExecutorKey, SessionServiceKey)，
 * 绝不导入具体模型、工具或存储实现。
 */

import { normalizeToolCallSignature } from "../runtime/tool-signature.ts";
import { ToolRecovery } from "../runtime/tool-recovery.ts";
import { ModelRequestError } from "../model/request-error.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { readdir } from "node:fs/promises";
import { estimateHistoryTokens } from "../context/compaction.ts";
import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import type { ChatMessage } from "../contracts/model.ts";
import {
  formatAttachmentSummary,
  MAX_ATTACHMENTS_PER_MESSAGE,
  materializeAttachments,
  validateContentParts
} from "../context/attachments.ts";
import {
  buildAtFileContextHint,
  extractAtFileAttachments,
  loadWorkspaceInstructions
} from "../context/project-memory.ts";
import {
  AgentGuardRegistryKey,
  AgentRunnerKey,
  AgentInstructionRegistryKey,
  AgentTurnMiddlewareRegistryKey,
  CompactionServiceKey,
  ContextBuilderKey,
  ModeServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type AgentRunner,
  type AgentTurnOptions,
  type AgentTurnResult
} from "../contracts/services.ts";
import type {
  SubagentUsage,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelUsage
} from "../contracts/model.ts";
import type { ToolCall, ToolResult } from "../contracts/tool.ts";
import { toolSubagentUsage } from "../runtime/subagent-usage.ts";
import { createThrottledToolProgressEmitter, toolProgressContext } from "../runtime/tool-progress.ts";
import { resolveToolEndDisplay, resolveToolStartDisplay } from "../runtime/tool-presentation.ts";
import { addModelUsage } from "../runtime/model-usage.ts";
import { extractPartialWriteCall, saveInterruptedWriteDraft } from "../tools/atomic-write.ts";
import { describeRuntimeShell } from "../tools/shell-exec.ts";

// 仅在本次请求仍提供完全相同的定义时省去目录副本。原始会话保留完整结果。
export function projectDiscovery(history: readonly ChatMessage[], discovery: ReadonlySet<string>, specs: NonNullable<ModelRequest["tools"]>) {
  const active = new Map(specs.map(s => [s.name, s]));
  return history.map(message => {
    if (message.role !== "tool" || !message.toolName || !discovery.has(message.toolName) ||
        message.toolStatus !== "completed" || message.parts?.length) return message;
    try {
      const data: unknown = JSON.parse(message.content);
      const items = data && typeof data === "object" && "tools" in data ? data.tools : data;
      if (!Array.isArray(items)) return message;
      let changed = false;
      for (const item of items as unknown[]) {
        if (!item || typeof item !== "object" || !("name" in item) || typeof item.name !== "string") continue;
        const spec = active.get(item.name);
        if (!spec) continue;
        if ("description" in item && item.description === spec.description) {
          Reflect.deleteProperty(item, "description");
          changed = true;
        }
        if ("parameters" in item && isDeepStrictEqual(item.parameters, spec.parameters)) {
          Reflect.deleteProperty(item, "parameters");
          changed = true;
        }
      }
      if (changed) return { ...message, content: JSON.stringify(data) };
    } catch { /* 非完整目录保留原文 */ }
    return message;
  });
}

export interface AgentLoopPluginConfig {
  initialTools?: readonly string[] | undefined;
  discoveryTool?: string | undefined;
  maxSteps: number;
  maxDynamicSteps: number;
  maxToolCalls: number;
  /** 剩余推理步数不低于该值前注入一次预算收尾提醒 */
  budgetRunwaySteps: number;
  /** 剩余工具调用次数不低于该值前注入一次预算收尾提醒 */
  budgetRunwayTools: number;
  rootDir: string;
  workspaceStateDir: string;
  workspaceRules: boolean;
  inheritLinCodeRules: boolean;
}

const DEFAULT_MAX_STEPS = 80;
const DEFAULT_MAX_TOOL_CALLS = 200;
const DEFAULT_BUDGET_RUNWAY_STEPS = 3;
const DEFAULT_BUDGET_RUNWAY_TOOLS = 15;
const MAX_PARALLEL_READONLY_TOOLS = 6;
const TRANSIENT_INFRA_ERR_RE =
  /render-process-gone|etimedout|timed out|timeout|epipe|econnreset|econnrefused|\boom\b/i;

function containsOmittedPlaceholder(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() === "[已省略]";
  if (Array.isArray(value)) return value.some((item) => containsOmittedPlaceholder(item, depth + 1));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      containsOmittedPlaceholder(v, depth + 1)
    );
  }
  return false;
}

function isTransientModelError(msg: string): boolean {
  return /超时|timeout|ETIMEDOUT|ECONNRESET|EPIPE|fetch failed|HTTP 429|HTTP 502|HTTP 503|HTTP 504|rate limit/i.test(
    msg
  );
}

function isContextOverflowError(msg: string): boolean {
  return /context[_\s-]*length|maximum context|too many tokens|token limit|prompt is too long|上下文.*超|超出.*上下文/i.test(
    msg
  );
}

function formatInvalidToolJson(name: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const position = /position\s+(\d+)/i.exec(message)?.[1];
  const location = position === undefined ? "位置未知" : `位置 ${position}`;
  return `错误: 工具 '${name}' 参数不是合法的 JSON (SyntaxError, ${location}): ${message}。请修正参数后重试。`;
}

function isValidJsonObjectText(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function getAttachedPartialToolCalls(err: unknown): readonly ToolCall[] | undefined {
  if (typeof err !== "object" || err === null) {
    return undefined;
  }
  const maybe = (err as { partialToolCalls?: unknown }).partialToolCalls;
  return Array.isArray(maybe) ? (maybe as readonly ToolCall[]) : undefined;
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return;
  }
  await new Promise<void>((resolveWait) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolveWait();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createAgentLoopPlugin(): PluginDefinition<AgentLoopPluginConfig> {
  let stopTurns: (() => Promise<void>) | undefined;
  return definePlugin({
    id: "agent-loop",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "Agent 循环",
    description: "驱动多步推理、工具调用闭环、预算收尾与中途纠偏。",
    category: "core",
    requires: [
      ModelProviderKey,
      ToolRegistryKey,
      ToolExecutorKey,
      SessionServiceKey,
      ContextBuilderKey
    ],
    optionalRequires: [
      ModeServiceKey,
      CompactionServiceKey,
      AgentGuardRegistryKey,
      AgentInstructionRegistryKey,
      AgentTurnMiddlewareRegistryKey,
      TaskPlanServiceKey
    ],
    provides: [AgentRunnerKey],

    validateConfig(raw: unknown): AgentLoopPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxSteps =
        typeof r["maxSteps"] === "number" && r["maxSteps"] > 0 ? r["maxSteps"] : DEFAULT_MAX_STEPS;
      const maxDynamicSteps =
        typeof r["maxDynamicSteps"] === "number" && Number.isFinite(r["maxDynamicSteps"]) && r["maxDynamicSteps"] >= maxSteps
          ? r["maxDynamicSteps"]
          : maxSteps >= 20
            ? Math.min(maxSteps * 2, 240)
            : maxSteps;
      const maxToolCalls =
        typeof r["maxToolCalls"] === "number" && r["maxToolCalls"] > 0
          ? r["maxToolCalls"]
          : DEFAULT_MAX_TOOL_CALLS;
      const budgetRunwaySteps =
        typeof r["budgetRunwaySteps"] === "number" && r["budgetRunwaySteps"] > 0
          ? r["budgetRunwaySteps"]
          : maxSteps >= 20
            ? Math.max(6, Math.min(12, Math.floor(maxSteps * 0.1)))
            : DEFAULT_BUDGET_RUNWAY_STEPS;
      const budgetRunwayTools =
        typeof r["budgetRunwayTools"] === "number" && r["budgetRunwayTools"] > 0
          ? r["budgetRunwayTools"]
          : DEFAULT_BUDGET_RUNWAY_TOOLS;
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      const workspaceStateDir = normalizeWorkspaceStateDir(
        typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined
      );
      for (const key of ["workspaceRules", "inheritLinCodeRules"]) {
        if (r[key] !== undefined && typeof r[key] !== "boolean") throw new Error("agent-loop." + key + " 必须是布尔值");
      }
      const initialTools = r["initialTools"];
      if (initialTools !== undefined && (!Array.isArray(initialTools) ||
          !initialTools.every((name: unknown) => typeof name === "string" && name.trim() !== ""))) {
        throw new Error("agent-loop.initialTools 必须为工具名数组");
      }
      const discoveryTool = r["discoveryTool"];
      if (discoveryTool !== undefined && (typeof discoveryTool !== "string" || !discoveryTool.trim())) {
        throw new Error("agent-loop.discoveryTool 必须为非空工具名");
      }
      return {
        initialTools,
        discoveryTool,
        maxSteps,
        maxDynamicSteps,
        maxToolCalls,
        budgetRunwaySteps,
        budgetRunwayTools,
        rootDir,
        workspaceStateDir,
        workspaceRules: r["workspaceRules"] !== false,
        inheritLinCodeRules: r["inheritLinCodeRules"] === true
      };
    },

    activate(ctx, config) {
      let model: ModelProvider = ctx.get(ModelProviderKey);
      const registry = ctx.get(ToolRegistryKey);
      const executor = ctx.get(ToolExecutorKey);
      const session = ctx.get(SessionServiceKey);
      const contextBuilder = ctx.get(ContextBuilderKey);
      const modeService = ctx.getOptional(ModeServiceKey);
      const compactionService = ctx.getOptional(CompactionServiceKey);
      const instructionRegistry = ctx.getOptional(AgentInstructionRegistryKey);

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) {
          model = ev.provider;
        }
      });

      const OUTPUT_FORMAT_SYSTEM_PROMPT =
        "输出排版规范：回复保持紧凑精炼，避免连续空行与多余客套；" +
        "列举多个工具、插件、文件清单或对比项时，优先使用简洁的 Markdown 表格或紧凑分组展示。" +
        "进度汇报规范：进入新阶段、完成一批关键工具调用或工具失败需调整策略时，用 1–2 句简洁自然语言同步进展与下一步意图；" +
        "琐碎单步查询不必逐条汇报，严禁在正文中复述大段内部指令或原始 JSON；" +
        "全部工具完成后，在最后一条回复中给出结构化、自包含的结果总结（含关键结论、产物路径与待确认项）。";

      const PLAN_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Plan 模式（只读分析与规划）：仅可执行只读检索与契约查询工具，" +
        "禁止修改文件、插件或执行终端命令。如需实施修改，请提示用户按 Tab 切换到 Build 模式。" +
        "读取办公文档或并行调研时，仅使用本轮工具列表中实际提供的对应能力。" +
        OUTPUT_FORMAT_SYSTEM_PROMPT;

      const BUILD_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Build 模式：允许修改工作区代码、新建/修改本地插件、更新 configs/*.json、" +
        "修改客户端代码以及使用本轮实际提供的受控终端能力。" +
        "新增交付物默认归档到工作区的 output/，优先遵循用户指定路径或项目已有目录约定。" +
        "重要事实核验原则：严禁仅凭历史对话记忆直接断言文件是否存在或内容是什么；回答文件状态或目录内容前，先使用本轮可用工具实时核对磁盘。" +
        "删除工作区文件或中间产物时，使用本轮提供的结构化删除能力指定明确路径；禁止拼接 cd/未展开变量/通配符执行递归删除，且严禁在未经用户明确授权下尝试提权。" +
        "构建或修改插件（Creator Mode）时必须严格遵守 LinCode 插件契约（参考 docs/PLUGIN_BUILDING_GUIDE.md 与 src/sdk.ts，" +
        "原生插件需声明 id/version/apiVersion/requires/provides/activate 并通过 ctx.onDispose 登记清理；" +
        "DSH 风格插件需导出 name/inject/apply 并使用 ctx.effect）。" +
        "插件开发时，只能使用当前工具列表中实际提供的契约检查、脚手架、编辑、校验或挂载能力；不要假定未提供的工具可用。" +
        "需要并行调研或隔离长上下文任务时，仅使用本轮已提供的协作能力。" +
        OUTPUT_FORMAT_SYSTEM_PROMPT;

      const IGNORE_SNAPSHOT_ENTRIES = new Set([".git", ".lincode", config.workspaceStateDir, "node_modules"]);
      const activeSteeringQueues = new Map<string, string[]>();
      ctx.onDispose(() => activeSteeringQueues.clear());
      const lastWorkspaceEntriesBySession = new Map<string, Set<string>>();
      const checkedInitialRestoreSessions = new Set<string>();

      const snapshotWorkspaceTopLevel = async (): Promise<Set<string> | undefined> => {
        try {
          const items = await readdir(config.rootDir);
          return new Set(items.filter((name) => !IGNORE_SNAPSHOT_ENTRIES.has(name)));
        } catch {
          return undefined;
        }
      };

      ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        const sid = ev?.sessionId ?? session.getSessionId?.() ?? "default";
        lastWorkspaceEntriesBySession.delete(sid);
        checkedInitialRestoreSessions.delete(sid);
      });
      ctx.on<{ oldSessionId?: string }>("session:active-deleted", (ev) => {
        const sid = ev?.oldSessionId ?? session.getSessionId?.() ?? "default";
        lastWorkspaceEntriesBySession.delete(sid);
        checkedInitialRestoreSessions.delete(sid);
      });

      let released = false;
      const turnScope = new AsyncLocalStorage<symbol>();
      const turns = new Map<symbol, Promise<AgentTurnResult>>();
      stopTurns = async () => {
        const current = turnScope.getStore();
        await Promise.allSettled([...turns].filter(([id]) => id !== current).map(([, turn]) => turn));
      };
      ctx.onDispose(() => {
        released = true;
      });
      const append: typeof session.append = (message) => {
        if (!released) {
          session.append(message);
        }
      };

      const runner: AgentRunner = {
        async runTurn(
          userInput: string,
          signal?: AbortSignal,
          turnOptions?: AgentTurnOptions
        ): Promise<AgentTurnResult> {
          const activeSessionId = turnOptions?.sessionId ?? session.getSessionId?.();
          const sessionKey = activeSessionId ?? "default";
          const sidField = activeSessionId ? { sessionId: activeSessionId } : {};
          let trimmed = userInput.trim();
          const hasAttachments =
            turnOptions?.attachments !== undefined && turnOptions.attachments.length > 0;
          if (trimmed === "" && !hasAttachments) {
            throw new Error("用户输入不能为空");
          }

          // 判断本轮之前是否已有历史消息（恢复的会话），并对比工作区外部变动
          const preHistory = session.getHistory();
          const turnMiddlewareRegistry = ctx.getOptional(AgentTurnMiddlewareRegistryKey);
          if (turnMiddlewareRegistry) {
            const mwResult = await turnMiddlewareRegistry.runBeforeTurn({
              sessionId: sessionKey,
              mode: modeService?.getMode() ?? "build",
              userInput: trimmed,
              history: preHistory,
              hasAttachments,
              signal: signal ?? ctx.signal
            });
            if (signal?.aborted || ctx.signal.aborted || mwResult.cancel === true) {
              const reason = mwResult.reason ?? "用户已取消";
              await ctx.emit("agent:turn:end", {
                ...sidField,
                status: "cancelled",
                steps: 0,
                toolCallsExecuted: 0,
                endReason: reason
              });
              return {
                status: "cancelled",
                reply: mwResult.reply ?? "",
                steps: 0,
                toolCallsExecuted: 0
              };
            }
            if (typeof mwResult.userInput === "string" && mwResult.userInput.trim() !== "") {
              trimmed = mwResult.userInput.trim();
            }
          }

          const atAttachments =
            trimmed !== ""
              ? await extractAtFileAttachments(config.rootDir, trimmed)
              : [];
          const explicitAttachments = hasAttachments
            ? validateContentParts(turnOptions!.attachments)
            : [];
          const combinedRawAttachments = [...explicitAttachments, ...atAttachments].slice(
            0,
            MAX_ATTACHMENTS_PER_MESSAGE
          );
          const materializedParts =
            combinedRawAttachments.length > 0
              ? await materializeAttachments(config.rootDir, combinedRawAttachments)
              : undefined;
          const attachmentSummary = materializedParts
            ? formatAttachmentSummary(materializedParts)
            : "";
          const effectiveUserContent =
            trimmed !== ""
              ? attachmentSummary
                ? `${trimmed}\n${attachmentSummary}`
                : trimmed
              : attachmentSummary || "(附件消息)";

          const hasRestoredHistory =
            !checkedInitialRestoreSessions.has(sessionKey) &&
            preHistory.some((m) => m.role !== "system");
          checkedInitialRestoreSessions.add(sessionKey);

          const currentEntries = await snapshotWorkspaceTopLevel();
          const lastWorkspaceEntries = lastWorkspaceEntriesBySession.get(sessionKey);
          let workspaceDeltaHint: string | undefined;
          if (lastWorkspaceEntries && currentEntries) {
            const added = [...currentEntries].filter((x) => !lastWorkspaceEntries.has(x));
            const removed = [...lastWorkspaceEntries].filter((x) => !currentEntries.has(x));
            if (added.length > 0 || removed.length > 0) {
              const parts: string[] = [];
              if (added.length > 0) {
                parts.push(`新增: ${added.slice(0, 10).join(", ")}`);
              }
              if (removed.length > 0) {
                parts.push(`移除: ${removed.slice(0, 10).join(", ")}`);
              }
              workspaceDeltaHint =
                `[工作区实时变化提醒] 自上一轮对话结束后工作区顶层发生了外部变动（${parts.join("；")}）。` +
                "在确认任何文件存在性或内容前，请务必调用工具重新核实最新磁盘状态。";
            }
          }
          const restoredHint = hasRestoredHistory
            ? "[历史会话恢复提醒] 当前上下文包含先前恢复的历史记录；磁盘文件可能已被外部修改或删除，回答文件状态前必须调用工具实时核验。"
            : undefined;

          const [workspaceInstructions, atFileContext] = await Promise.all([
            config.workspaceRules
              ? loadWorkspaceInstructions(config.rootDir, undefined, config.workspaceStateDir, config.inheritLinCodeRules)
              : undefined,
            buildAtFileContextHint(config.rootDir, trimmed)
          ]);

          append({
            role: "user",
            content: effectiveUserContent,
            ...(materializedParts && materializedParts.length > 0
              ? { parts: materializedParts }
              : {})
          });
          await ctx.emit("agent:turn:start", { ...sidField, userInput: effectiveUserContent });

          let steps = 0;
          const turnStartedAt = Date.now();
          let toolCallsExecuted = 0;
          let accumulatedUsage: ModelUsage | undefined;
          let unknownCached = false;
          let emptyReplyRetries = 0;
          let emptyLengthRetries = 0;
          let nextMaxTokens: number | undefined;
          let lengthContinueRetries = 0;
          let modelTimeoutRetries = 0;
          let contextOverflowRetries = 0;
          let budgetWarningInjected = false;
          let actualToolExecutions = 0;
          let progressRevision = 0;
          let lastFailure: { tool: string; message: string; count: number } | undefined;
          // 只软提示，独立于连续写失败上限。查询、翻页及换参数不抹去前一次阻断。
          const recovery = new ToolRecovery();
          let blockedSteps = 0;
          const initialTools = turnOptions?.toolNames ?? config.initialTools;
          const toolProjection = initialTools === undefined ? undefined : new Set(initialTools);
          const discoveryTools = new Set(["discover_tools"]);
          if (config.discoveryTool && turnOptions?.toolNames === undefined) discoveryTools.add(config.discoveryTool);
          if (toolProjection) {
            for (const name of [...discoveryTools, "read_tool_output"]) {
              if (registry.get(name)) {
                toolProjection.add(name);
              }
            }
          }
          const getModelToolSpecs = (): NonNullable<ModelRequest["tools"]> => {
            const specs = registry.listSpecs();
            return toolProjection
              ? specs.filter((spec) => toolProjection.has(spec.name))
              : specs;
          };
          const recentToolResults = new Map<
            string,
            { output: string; progressRevision: number; retryAdvice: string }
          >();
          const toolCallAttempts = new Map<string, number>();
          let accumulatedReply = "";
          let stepStreamedText = "";
          let emptyReplyHint: string | undefined;
          let steeringHint: string | undefined;
          // 工具额度用尽后只允许一次不执行工具的收尾总结，避免整轮以固定提示戛然而止
          let budgetWrapupHint: string | undefined;
          let budgetWrapupDone = false;
          let toolBudgetEndReason: string | undefined;
          let stoppedByBusiness = false;
          let stepCeiling = config.maxSteps;
          let progressEvents = 0;
          let lastProgressRevisionAtCheck = 0;
          const recentReadonlyResults = new Map<string, { output: string; step: number }>();
          const steeredReadonlyTools = new Set<string>();

          const rescuePartialWriteCalls = async (
            calls: readonly ToolCall[] | undefined,
            reason: string
          ): Promise<string[]> => {
            const savedPaths: string[] = [];
            if (!calls || calls.length === 0) {
              return savedPaths;
            }
            for (const tc of calls) {
              const extracted = extractPartialWriteCall(tc.name, tc.rawArguments);
              if (extracted?.content && extracted.content.length > 0) {
                try {
                  const saved = await saveInterruptedWriteDraft(
                    config.rootDir,
                    extracted.path,
                    extracted.content,
                    reason,
                    config.workspaceStateDir
                  );
                  savedPaths.push(saved.draftRelPath);
                } catch {
                  // 草稿抢救失败不阻断取消收尾
                }
              }
            }
            return savedPaths;
          };

          const buildUsage = (): ModelUsage | undefined => accumulatedUsage;

          const emitTurnEnd = async (payload: {
            status: AgentTurnResult["status"] | "error";
            steps: number;
            toolCallsExecuted: number;
            error?: string | undefined;
            endReason?: string | undefined;
          }): Promise<ModelUsage | undefined> => {
            const nextSnapshot = await snapshotWorkspaceTopLevel();
            if (nextSnapshot) {
              lastWorkspaceEntriesBySession.set(sessionKey, nextSnapshot);
            }
            const usage = buildUsage();
            await ctx.emit("agent:turn:end", {
              ...sidField,
              status: payload.status,
              steps: payload.steps,
              toolCallsExecuted: payload.toolCallsExecuted,
              toolCallsAttempted: payload.toolCallsExecuted,
              actualToolExecutions,
              usage,
              ...(payload.endReason !== undefined ? { endReason: payload.endReason } : {}),
              ...(payload.error !== undefined ? { error: payload.error } : {})
            });
            return usage;
          };

          const finishTurn = async (
            result: AgentTurnResult,
            endReason?: string
          ): Promise<AgentTurnResult> => {
            session.recordTurnEnd?.({
              modelId: model.name,
              status: result.status,
              ...(endReason !== undefined ? { endReason } : {}),
              time: { start: turnStartedAt, end: Date.now() },
              ...(buildUsage() ? { usage: buildUsage() } : {})
            });
            const usage = await emitTurnEnd({ ...result, endReason });
            return usage ? { ...result, usage } : result;
          };

          const savePartialAndCancel = async (
            interruptedCalls?: readonly ToolCall[]
          ): Promise<AgentTurnResult> => {
            const rescuedDrafts = await rescuePartialWriteCalls(
              interruptedCalls,
              "用户取消或流式中断导致文件写入未完成"
            );
            const partial = (accumulatedReply + stepStreamedText).trim();
            stepStreamedText = "";
            accumulatedReply = "";
            const rescueNote =
              rescuedDrafts.length > 0
                ? `\n[残缺文件保护] 未完成的写盘片段已备份至 ${rescuedDrafts.join(", ")}，原目标文件未受影响。`
                : "";
            if (partial.length > 0 || rescueNote !== "") {
              const historyNow = session.getHistory();
              const tailMsg = historyNow[historyNow.length - 1];
              const hasOpenToolCalls =
                tailMsg?.role === "assistant" && (tailMsg.toolCalls?.length ?? 0) > 0;
              if (!hasOpenToolCalls) {
                append({
                  role: "assistant",
                  content: `${partial}${rescueNote}\n\n[生成已取消]`.trim()
                });
              }
            }
            return finishTurn(
              { status: "cancelled", reply: `${partial}${rescueNote}`.trim(), steps, toolCallsExecuted },
              rescuedDrafts.length > 0 ? "用户已取消生成（残缺写入已保护备份）" : "用户已取消生成"
            );
          };

          const guards = ctx.getOptional(AgentGuardRegistryKey);
          const handoff = async (reason: string): Promise<AgentTurnResult | undefined> => {
            if (signal?.aborted || ctx.signal.aborted || !guards?.pending() || !guards.handoff) return;
            const reply = await guards.handoff(reason).catch(() => undefined);
            if (!reply?.trim()) return;
            if (signal?.aborted || ctx.signal.aborted) return savePartialAndCancel();
            append({ role: "assistant", content: reply });
            await ctx.emit("agent:text:delta", { ...sidField, delta: reply, step: steps });
            return finishTurn({ status: "partial", reply, steps, toolCallsExecuted }, reason);
          };
          let pending: string | undefined;
          let lastReminder: string | undefined;
          const runModelStep = async (req: ModelRequest, step: number): Promise<ModelResponse> => {
            stepStreamedText = "";
            if (typeof model.completeStream === "function") {
              let finalResponse: ModelResponse | undefined;
              for await (const ev of model.completeStream(req)) {
                if (ev.type === "reasoning_delta") {
                  await ctx.emit("agent:reasoning:delta", { ...sidField, delta: ev.delta, step });
                } else if (ev.type === "text_delta") {
                  stepStreamedText += ev.delta;
                  // 收尾时先缓冲正文，避免将模型输出的伪工具调用流式显示给用户。
                  if (!budgetWrapupDone && !pending) await ctx.emit("agent:text:delta", { ...sidField, delta: ev.delta, step });
                } else if (ev.type === "done") {
                  finalResponse = ev.response;
                }
              }
              if (!finalResponse) {
                throw new Error("模型流式响应未返回完成事件");
              }
              return finalResponse;
            }
            const res = await model.complete(req);
            if (res.reasoningContent) {
              await ctx.emit("agent:reasoning:delta", { ...sidField, delta: res.reasoningContent, step });
            }
            if (res.content.length > 0) {
              stepStreamedText = res.content;
              if (!budgetWrapupDone && !pending) await ctx.emit("agent:text:delta", { ...sidField, delta: res.content, step });
            }
            return res;
          };

          const turnQueueKey = activeSessionId ?? "default";
          activeSteeringQueues.set(turnQueueKey, []);
          const drainSteeredMessages = async (): Promise<number> => {
            const queue = activeSteeringQueues.get(turnQueueKey);
            if (!queue || queue.length === 0) return 0;
            const drained = queue.splice(0, queue.length);
            for (const text of drained) {
              append({ role: "user", content: text });
              await ctx.emit("agent:turn:steered", {
                ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                content: text
              });
            }
            lastFailure = undefined;
            recovery.reset();
            blockedSteps = 0;
            return drained.length;
          };

          try {
          while (steps < stepCeiling) {
            if (signal?.aborted || ctx.signal.aborted) {
              return savePartialAndCancel();
            }

            steps += 1;
            await ctx.emit("agent:step:start", { ...sidField, step: steps });
            await compactionService?.compactIfNeeded(activeSessionId, signal);
            const modelToolSpecs = budgetWrapupDone ? [] : getModelToolSpecs();
            const baseMessages = contextBuilder.buildMessages(projectDiscovery(session.getHistory(), discoveryTools, modelToolSpecs), {
              sessionId: activeSessionId
            });
            const mode = modeService?.getMode();
            const modePrompt =
              mode === "build"
                ? BUILD_MODE_SYSTEM_PROMPT
                : mode === "plan"
                  ? PLAN_MODE_SYSTEM_PROMPT
                  : undefined;
            // 接近预算尾声时注入软提醒，引导模型完成关键验证并输出接力摘要
            let budgetRunwayHint: string | undefined;
            const remainingSteps = stepCeiling - steps;
            const remainingTools = config.maxToolCalls - toolCallsExecuted;
            if (
              !budgetWarningInjected &&
              ((stepCeiling >= 6 && remainingSteps <= config.budgetRunwaySteps) ||
                (config.maxToolCalls >= 10 && remainingTools <= config.budgetRunwayTools))
            ) {
              budgetWarningInjected = true;
              budgetRunwayHint =
                `[预算收尾提醒] 当前本轮剩余约 ${remainingSteps} 步推理 / ${remainingTools} 次工具调用。` +
                "请优先收口当前关键文件修改与验证，停止探索性查阅；若仍有后续步骤，请清晰列出已完成项与下一步计划，方便用户直接回复「继续」无缝接力。";
            }

            const runtimeShellHint = registry.get("run_command") ? describeRuntimeShell().promptHint : undefined;
            const staticSystems = [
              modePrompt,
              runtimeShellHint,
              toolProjection
                ? `当前任务工具投影：${modelToolSpecs
                    .flatMap((spec) => (spec.name ? [spec.name] : []))
                    .join(", ") || "无"}。只调用这些工具。${
                    registry.get("discover_tools")
                      ? "缺少能力时可调用 discover_tools 搜索并按需启用。"
                      : ""
                  }`
                : registry.get("discover_tools")
                  ? "当前已提供全部可用工具，请直接调用工具列表中的对应工具，无需重复调用 discover_tools。"
                  : undefined,
              workspaceInstructions
            ]
              .filter((text): text is string => typeof text === "string" && text.length > 0)
              .map((content) => ({ role: "system" as const, content }));

            const ephemeralSystems = [
              (() => {
                const plan = ctx.getOptional(TaskPlanServiceKey)?.getPlan();
                return plan?.steps.length
                  ? `任务检查点（续跑/压缩后持续恢复）：${plan.goal ? `目标：${plan.goal}；` : ""}${plan.steps
                      .map((step) => `${step.title} [${step.status}]`)
                      .join("；")}`
                  : undefined;
              })(),
              atFileContext,
              restoredHint,
              workspaceDeltaHint,
              emptyReplyHint,
              recovery.takeHint() || steeringHint,
              budgetRunwayHint,
              budgetWrapupHint
            ]
              .filter((text): text is string => typeof text === "string" && text.length > 0)
              .map((content) => ({ role: "system" as const, content, ephemeral: true as const }));
            emptyReplyHint = undefined;
            steeringHint = undefined;
            budgetWrapupHint = undefined;

            const baseSystemMsgs = baseMessages.filter((m) => m.role === "system");
            const baseDialogMsgs = baseMessages.filter((m) => m.role !== "system");
            let staticInstructionMsgs: ChatMessage[] = [];
            let ephemeralInstructionMsgs: ChatMessage[] = [];
            const prefixAndDialog: ChatMessage[] = [
              ...staticSystems,
              ...baseSystemMsgs,
              ...baseDialogMsgs,
              ...ephemeralSystems
            ];
            if (instructionRegistry) {
              const available = model.contextWindow === undefined
                ? 6_000
                : model.contextWindow - (model.maxOutputTokens ?? 2048) - estimateHistoryTokens(prefixAndDialog);
              const totalBudget = Math.min(6_000, available);
              const staticItems = await instructionRegistry.collect({
                sessionId: activeSessionId ?? "default",
                mode: mode ?? "build",
                input: userInput,
                placement: "static",
                signal
              }, totalBudget);
              if (signal?.aborted) return savePartialAndCancel();
              const usedByStatic = staticItems.reduce((sum, text) => sum + text.length + 4, 0);
              const ephemeralItems = await instructionRegistry.collect({
                sessionId: activeSessionId ?? "default",
                mode: mode ?? "build",
                input: userInput,
                placement: "ephemeral",
                signal
              }, Math.max(0, totalBudget - usedByStatic));
              if (signal?.aborted) return savePartialAndCancel();
              staticInstructionMsgs = staticItems.map((content) => ({ role: "system" as const, content }));
              ephemeralInstructionMsgs = ephemeralItems.map((content) => ({
                role: "system" as const,
                content,
                ephemeral: true as const
              }));
            }
            const messages: ChatMessage[] = [
              ...staticSystems,
              ...baseSystemMsgs,
              ...staticInstructionMsgs,
              ...baseDialogMsgs,
              ...ephemeralSystems,
              ...ephemeralInstructionMsgs
            ];
            pending = guards?.pending();
            await ctx.emit("agent:prompt:built", {
              ...sidField,
              step: steps,
              messageCount: messages.length,
              systemPrompts: messages.filter((m) => m.role === "system").map((m) => m.content),
              toolNames: modelToolSpecs?.map((tool) => tool.name) ?? []
            });
            let response: ModelResponse;
            const stepStartedAt = Date.now();
            const maxTokens = nextMaxTokens;
            try {
              response = await runModelStep(
                {
                  messages,
                  tools: modelToolSpecs,
                  ...(activeSessionId ? { cacheKey: activeSessionId } : {}),
                  enablePromptCache: true,
                  ...(maxTokens !== undefined ? { maxTokens } : {}),
                  signal
                },
                steps
              );
            } catch (stepErr: unknown) {
              if (signal?.aborted || ctx.signal.aborted) {
                return savePartialAndCancel(getAttachedPartialToolCalls(stepErr));
              }
              const stepMsg = stepErr instanceof Error ? stepErr.message : String(stepErr);

              // 上下文窗口溢出自动恢复：强制压缩历史后重跑本步
              if (
                isContextOverflowError(stepMsg) &&
                compactionService &&
                contextOverflowRetries < 2
              ) {
                contextOverflowRetries += 1;
                const compacted = await compactionService.compact({
                  sessionId: activeSessionId,
                  force: true,
                  signal,
                  instructions: "上下文超出模型限制，请高度浓缩早期历史并保留关键文件路径、未完成任务与错误。"
                });
                if (compacted.compacted) {
                  steps -= 1;
                  continue;
                }
              }

              // 瞬态超时 / 5xx / 网络波动自动退避重试（最多 2 次）
              if (isTransientModelError(stepMsg) && modelTimeoutRetries < 2) {
                modelTimeoutRetries += 1;
                await sleepAbortable(1000 * modelTimeoutRetries, signal);
                if (signal?.aborted || ctx.signal.aborted) {
                  return savePartialAndCancel(getAttachedPartialToolCalls(stepErr));
                }
                response = await runModelStep(
                  {
                    messages,
                    tools: modelToolSpecs,
                    signal
                  },
                  steps
                );
              } else {
                const rescued = await rescuePartialWriteCalls(
                  getAttachedPartialToolCalls(stepErr),
                  `模型请求中断 (${stepMsg})`
                );
                if (rescued.length > 0 && stepErr instanceof Error) {
                  throw new Error(
                    `${stepErr.message}（残缺文件保护：未完成的写盘草稿已备份至 ${rescued.join(", ")}）`,
                    { cause: stepErr }
                  );
                }
                throw stepErr;
              }
            }
            if (budgetWrapupDone && toolBudgetEndReason !== undefined) {
              // 收尾请求没有提供工具。即使供应商仍返回调用，也不执行或写入未配对的历史。
              const markup = response.content.search(/<\s*[|｜]\s*DSML\s*[|｜]/i);
              const summary = (markup < 0 ? response.content : response.content.slice(0, markup)).trim();
              const reply = [summary, toolBudgetEndReason].filter(Boolean).join("\n\n");
              response = { ...response, content: reply, toolCalls: undefined, finishReason: "stop" };
              stepStreamedText = "";
              if (!pending) await ctx.emit("agent:text:delta", { delta: reply, step: steps });
            }
            // 空输出长度截断优先扩容重试，避免被 pending() 提前误判为过早结束而覆盖 finishReason
            const isEmptyLengthTruncation =
              !(response.toolCalls?.length) &&
              response.content.trim() === "" &&
              response.finishReason === "length";
            let canRetryEmptyLength = false;
            let expandedEmptyLengthTokens: number | undefined;
            if (isEmptyLengthTruncation && !signal?.aborted && !ctx.signal.aborted) {
              const used = response.usage?.completionTokens ?? maxTokens ?? 16_384;
              const expanded = Math.min(model.maxOutputTokens ?? 65_536, Math.max(32_768, used * 2));
              if ((emptyLengthRetries === 0 || (emptyLengthRetries === 1 && expanded > (maxTokens ?? used))) && steps < stepCeiling) {
                canRetryEmptyLength = true;
                expandedEmptyLengthTokens = expanded;
              }
            }
            // 先验收再发布终态。给模型一次按当前阻碍继续调度的机会。
            const premature = !canRetryEmptyLength && pending && !response.toolCalls?.length ? pending : undefined;
            if (premature) {
              response = { ...response, content: premature, finishReason: "stop" };
              stepStreamedText = "";
            } else if (!canRetryEmptyLength && pending && response.content) {
              await ctx.emit("agent:text:delta", { delta: response.content, step: steps });
            }
            const rawToolCallCount = response.toolCalls?.length ?? 0;
            const stepHasText = response.content.trim() !== "";
            const stepPhase = stepHasText
              ? response.phase ??
                (rawToolCallCount > 0 || Boolean(premature) || canRetryEmptyLength
                  ? "commentary"
                  : "final_answer")
              : undefined;
            await ctx.emit("agent:step:end", {
              ...sidField,
              step: steps,
              modelMs: Math.max(0, Date.now() - stepStartedAt),
              replyPreview: response.content.slice(0, 160),
              toolCallCount: rawToolCallCount,
              ...(stepPhase ? { phase: stepPhase } : {}),
              usage: response.usage
            });

            if (response.usage) {
              accumulatedUsage = addModelUsage(accumulatedUsage, response.usage);
              if (unknownCached) delete accumulatedUsage.cachedPromptTokens;
              compactionService?.recordUsage(activeSessionId ?? "default", response.usage);
            } else {
              unknownCached = true;
              if (accumulatedUsage) delete accumulatedUsage.cachedPromptTokens;
            }

            if (canRetryEmptyLength) {
              emptyLengthRetries += 1;
              nextMaxTokens = expandedEmptyLengthTokens;
              emptyReplyHint =
                "[系统提示] 上一步已耗尽输出 Token，未返回正文或工具调用。请缩短推理并直接给出接下来的操作或简明答复。";
              continue;
            }

            if (premature && !signal?.aborted && !ctx.signal.aborted) {
              if (!toolBudgetEndReason && steps < stepCeiling && lastReminder !== premature) {
                lastReminder = premature;
                steeringHint = premature;
                continue;
              }
              const report = await handoff(toolBudgetEndReason ?? "模型结束时仍有未完成事项");
              if (report) return report;
              const reason = [premature, toolBudgetEndReason].filter(Boolean).join("\n");
              await ctx.emit("agent:text:delta", { delta: reason, step: steps });
              append({
                role: "assistant",
                content: reason,
                phase: "final_answer",
                modelId: model.name,
                ...(response.usage ? { usage: response.usage } : {}),
                finishReason: response.finishReason,
                time: { start: stepStartedAt, end: Date.now() }
              });
              return finishTurn({ status: "blocked", reply: reason, steps, toolCallsExecuted }, reason);
            }
            const toolCalls = response.toolCalls ?? [];
            if (toolCalls.length === 0 && response.content.trim() === "") {
              if (response.finishReason === "length") {
                const used = response.usage?.completionTokens ?? maxTokens ?? 16_384;
                const expanded = Math.min(model.maxOutputTokens ?? 65_536, Math.max(32_768, used * 2));
                if ((emptyLengthRetries === 0 || (emptyLengthRetries === 1 && expanded > (maxTokens ?? used))) && steps < stepCeiling) {
                  emptyLengthRetries += 1;
                  nextMaxTokens = expanded;
                  emptyReplyHint =
                    "[系统提示] 上一步已耗尽输出 Token，未返回正文或工具调用。请缩短推理并直接给出接下来的操作或简明答复。";
                  continue;
                }
                if (accumulatedReply.trim() === "") {
                  throw new Error("模型耗尽输出 Token，未返回可见文本或工具调用");
                }
              } else if (toolCallsExecuted > 0 && emptyReplyRetries < 1 && steps < stepCeiling) {
                emptyReplyRetries += 1;
                emptyReplyHint =
                  "[系统提示] 工具已执行完毕，但上一轮未返回可见文本。请直接根据已有工具结果向用户总结作答，不要输出空内容。";
                continue;
              }
            }
            nextMaxTokens = undefined;
            emptyLengthRetries = 0;

            if (signal?.aborted) {
              return savePartialAndCancel();
            }
            stepStreamedText = "";
            append({
              role: "assistant",
              content: response.content,
              ...(stepPhase ? { phase: stepPhase } : {}),
              toolCalls: response.toolCalls,
              ...(response.usage ? { usage: response.usage } : {}),
              // 保存推理文本、模型标识、结束原因与起止时间，供会话分析。
              ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}),
              modelId: model.name,
              finishReason: response.finishReason,
              time: { start: stepStartedAt, end: Date.now() }
            });

            if (toolCalls.length === 0) {
              // 收尾总结保留原有阻断原因和终态。
              if (toolBudgetEndReason !== undefined) {
                return finishTurn(
                  {
                    status: stoppedByBusiness ? "blocked" : "budget_exhausted",
                    reply: (accumulatedReply + response.content).trim() || toolBudgetEndReason,
                    steps,
                    toolCallsExecuted
                  },
                  toolBudgetEndReason
                );
              }
              if (
                response.finishReason === "length" &&
                response.content.trim() !== "" &&
                lengthContinueRetries < 3 &&
                steps < stepCeiling
              ) {
                lengthContinueRetries += 1;
                accumulatedReply += response.content;
                emptyReplyHint =
                  "[系统提示] 你的上一段回复因单次 Token 上限被截断。请紧接上文末尾继续输出剩余内容，不要重复已输出的部分。";
                continue;
              }

              let endReason = "已完成";
              if (response.finishReason === "length") {
                endReason = "达到单次输出 Token 上限 (length) 截断";
              } else if (response.content.trim() === "") {
                endReason =
                  toolCallsExecuted > 0
                    ? emptyReplyRetries > 0
                      ? "模型完成工具调用后返回空文本（已重试仍无输出）"
                      : "模型完成工具调用后返回空文本（可能耗尽思考/输出预算）"
                    : "模型返回空内容";
              } else if (response.finishReason === "unknown") {
                endReason = "模型未明确返回结束原因 (unknown)";
              }
              if (
                !signal?.aborted &&
                !ctx.signal.aborted &&
                steps < stepCeiling &&
                (await drainSteeredMessages()) > 0
              ) {
                accumulatedReply = "";
                continue;
              }
              return finishTurn(
                {
                  status: "completed",
                  reply: accumulatedReply + response.content,
                  steps,
                  toolCallsExecuted
                },
                endReason
              );
            }

            const appendCancelledResults = (startIndex: number): void => {
              // 取消时必须为同一 assistant 消息中尚未处理的每个 toolCall 补齐结果，
              // 否则历史会留下不配对的 toolCalls，导致下一次模型请求失败。
              for (let i = startIndex; i < toolCalls.length; i += 1) {
                const pending = toolCalls[i]!;
                append({
                  role: "tool",
                  toolCallId: pending.id,
                  toolName: pending.name,
                  toolStatus: "cancelled",
                  toolOutcome: {
                    version: 1,
                    category: "execution",
                    status: "failed",
                    retryAdvice: "safe",
                    message: "该调用在取消时尚未执行"
                  },
                  content: "错误: 执行已取消"
                });
              }
            };

            let hitBudget = false;
            let blockedCalls = 0;
            const pendingUserMessages: string[] = [];

            const executeSingleToolCall = async (
              call: ToolCall
            ): Promise<{
              result: ToolResult;
              subagentUsage?: SubagentUsage[];
              normalizedOutput: string;
              isQuestionAnswered: boolean;
              startedAt: number;
              endedAt?: number;
              executed: boolean;
            }> => {
              const startedAt = Date.now();
              const definition = registry.get(call.name);
              const repeatable =
                definition?.metadata?.readOnly !== true && definition?.interactive !== true;
              // Preserve any recoverable partial file content before treating truncated arguments as malformed JSON.
              if (
                response.finishReason === "length" &&
                (call.name === "write_file" ||
                  call.name === "edit_file" ||
                  !isValidJsonObjectText(call.rawArguments))
              ) {
                const rescued = await rescuePartialWriteCalls(
                  [call],
                  "模型输出触及 max_tokens (length) 导致工具调用参数截断"
                );
                const draftHint =
                  rescued.length > 0 ? `（已生成片段已备份至 ${rescued.join(", ")}）` : "";
                const truncatedOut =
                  `错误: 残缺文件保护已拦截 '${call.name}' — 上一次回复因单次输出 Token 上限 (length) 被强制截断${draftHint}。` +
                  "原文件未被修改，请缩小单次写入体积、拆分文件或改用 edit_file 分步修改。";
                return {
                  result: {
                    callId: call.id,
                    toolName: call.name,
                    ok: false,
                    output: truncatedOut,
                    outcome: {
                      version: 1,
                      category: "execution",
                      status: "failed",
                      retryAdvice: "correct-input",
                      message: truncatedOut
                    }
                  },
                  normalizedOutput: truncatedOut,
                  isQuestionAnswered: false,
                  startedAt,
                  executed: false
                };
              }
              let argumentParseError: unknown;
              let parsedArgs: unknown;
              try {
                parsedArgs = JSON.parse(call.rawArguments);
              } catch (err: unknown) {
                argumentParseError = err;
              }
              if (argumentParseError === undefined && containsOmittedPlaceholder(parsedArgs)) {
                const output = `错误: 工具 '${call.name}' 参数包含历史压缩占位符 '[已省略]'，请重新填入真实完整参数后再调用。`;
                return {
                  result: {
                    callId: call.id,
                    toolName: call.name,
                    ok: false,
                    output,
                    outcome: {
                      version: 1,
                      category: "execution",
                      status: "failed",
                      retryAdvice: "correct-input",
                      message: output
                    }
                  },
                  normalizedOutput: output,
                  isQuestionAnswered: false,
                  startedAt,
                  executed: false
                };
              }
              const signature = normalizeToolCallSignature(call);
              const callAttempts = (toolCallAttempts.get(signature) ?? 0) + 1;
              toolCallAttempts.set(signature, callAttempts);
              if (callAttempts >= 3) {
                steeringHint =
                  `[防死循环提示] 工具 '${call.name}' 与参数已连续重复 ${callAttempts} 次。` +
                  "只读轮询仍可继续，但应先比较结果；若没有状态变化，请改用能推进任务的操作或直接收尾。";
              }
              const previous = repeatable ? recentToolResults.get(signature) : undefined;
              if (
                previous &&
                previous.progressRevision === progressRevision &&
                previous.retryAdvice !== "safe"
              ) {
                blockedCalls += 1;
                const output =
                  `错误: 已拦截工具 '${call.name}' 的无进展重复调用；上次结果为：` +
                  `${previous.output.slice(0, 240)}。请先修正参数、核对/推进工程状态，或改为合法只读轮询后再试。`;
                return {
                  result: {
                    callId: call.id,
                    toolName: call.name,
                    ok: false,
                    output,
                    outcome: {
                      version: 1,
                      category: "execution",
                      status: "failed",
                      retryAdvice: "correct-input",
                      message: "无进展的重复调用已在执行前拦截"
                    }
                  },
                  normalizedOutput: output,
                  isQuestionAnswered: false,
                  startedAt,
                  executed: false
                };
              }
              if (argumentParseError !== undefined) {
                const output = formatInvalidToolJson(call.name, argumentParseError);
                const result: ToolResult = {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output,
                  outcome: {
                    version: 1,
                    category: "execution",
                    status: "failed",
                    retryAdvice: "correct-input",
                    message: output
                  }
                };
                if (repeatable) {
                  recentToolResults.set(signature, {
                    output,
                    progressRevision,
                    retryAdvice: "correct-input"
                  });
                }
                return {
                  result,
                  normalizedOutput: output,
                  isQuestionAnswered: false,
                  startedAt,
                  executed: false
                };
              }
              const subagentUsage: SubagentUsage[] = [];
              let result: ToolResult;
              let executed = false;
              const progressEmitter = createThrottledToolProgressEmitter((update) => {
                void ctx
                  .emit("agent:tool:progress", {
                    ...sidField,
                    callId: call.id,
                    name: call.name,
                    ...update,
                    elapsedMs: Math.max(0, Date.now() - startedAt)
                  })
                  .catch(() => {});
              });
              try {
                result = await toolProgressContext.run(progressEmitter, () =>
                  toolSubagentUsage.run(subagentUsage, () => executor.execute(call, signal))
                );
                executed = result.executed ?? true;
                if (executed) {
                  actualToolExecutions += 1;
                }
              } catch (err: unknown) {
                // 执行器异常也必须转成结构化 tool 结果，保证 assistant toolCalls 成对闭合。
                const message = err instanceof Error ? err.message : String(err);
                actualToolExecutions += 1;
                executed = true;
                result = {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: `错误: 工具执行异常: ${message}`,
                  executed: true,
                  outcome: {
                    version: 1,
                    category: "execution",
                    status: "unknown",
                    retryAdvice: "verify-first",
                    message
                  }
                };
              }
              const outcome = result.outcome ?? {
                version: 1 as const,
                category: "execution" as const,
                status: result.ok ? "succeeded" as const : "unknown" as const,
                retryAdvice: result.ok ? "do-not-replay" as const : "verify-first" as const
              };
              const normalizedOutput =
                result.output.trim() === ""
                  ? result.ok
                    ? "(工具执行成功，无输出内容)"
                    : "错误: 工具执行失败且未返回具体信息"
                  : result.output;
              const isReadOnly = definition?.metadata?.readOnly === true && definition.interactive !== true;
              const stateChanged = outcome.stateChanged ?? (repeatable && !isReadOnly);
              // 部分完成可明确报告进展，但未知写入仍需核对，不能清除旧调用的重放保护。
              if (outcome.category !== "policy" && stateChanged &&
                  ((result.ok && outcome.status === "succeeded") || (outcome.stateChanged === true && outcome.status === "unknown"))) {
                progressEvents++;
              }
              if (
                result.ok &&
                outcome.category !== "policy" &&
                outcome.status === "succeeded" &&
                stateChanged
              ) {
                progressRevision += 1;
                toolCallAttempts.clear();
                recentToolResults.clear();
                recentReadonlyResults.clear();
                steeredReadonlyTools.clear();
              }
              if (isReadOnly && result.ok && outcome.retryAdvice !== "safe") {
                const prior = recentReadonlyResults.get(signature);
                if (prior && prior.step < steps && prior.output === normalizedOutput && !steeredReadonlyTools.has(call.name)) {
                  steeringHint = `[系统提示] 只读工具 ${call.name} 再次返回了相同结果。请先使用现有信息推进，或调整查询以核对可能变化的状态。`;
                  steeredReadonlyTools.add(call.name);
                }
                recentReadonlyResults.set(signature, { output: normalizedOutput, step: steps });
              } else if (isReadOnly) {
                recentReadonlyResults.delete(signature);
                steeredReadonlyTools.delete(call.name);
              }
              if (
                repeatable &&
                outcome.category !== "policy" &&
                outcome.retryAdvice !== "safe" &&
                !(!result.ok && TRANSIENT_INFRA_ERR_RE.test(normalizedOutput))
              ) {
                recentToolResults.set(signature, {
                  output: normalizedOutput,
                  progressRevision,
                  retryAdvice: outcome.retryAdvice
                });
              }
              const isQuestionAnswered =
                result.toolName === "question" &&
                result.ok &&
                normalizedOutput.startsWith("# Questions\n");
              if (toolProjection && discoveryTools.has(call.name) && result.ok) {
                try {
                  const discovered: unknown = JSON.parse(normalizedOutput);
                  const items = typeof discovered === "object" && discovered !== null && "tools" in discovered
                    ? discovered.tools : discovered;
                  if (Array.isArray(items)) {
                    for (const item of items) {
                      if (
                        typeof item === "object" &&
                        item !== null &&
                        typeof (item as { name?: unknown }).name === "string" &&
                        registry.get((item as { name: string }).name)
                      ) {
                        toolProjection.add((item as { name: string }).name);
                      }
                    }
                  }
                } catch {
                  // A malformed discovery response cannot expand the allowlisted projection.
                }
              }
              return {
                result: { ...result, outcome: isReadOnly && result.ok && outcome.stateChanged === undefined
                  ? { ...outcome, stateChanged: false } : outcome },
                subagentUsage,
                normalizedOutput,
                isQuestionAnswered,
                endedAt: Date.now(),
                startedAt,
                executed
              };
            };

            const finalizeToolResult = async (
              execRes: {
                result: ToolResult;
                subagentUsage?: SubagentUsage[];
                normalizedOutput: string;
                isQuestionAnswered: boolean;
                startedAt: number;
                endedAt?: number;
                executed: boolean;
              }
            ): Promise<void> => {
              const { result, normalizedOutput, isQuestionAnswered, executed } = execRes;
              // 参数变化（如事务名）不能掩盖同一业务错误。按消息顺序统计，安全轮询不受限。
              const outcome = result.outcome;
              if (executed && outcome?.stateChanged === true) lastReminder = undefined;
              if (executed) recovery.observe(result, discoveryTools.has(result.toolName) ||
                ["read_file", "grep", "glob", "list_files"].includes(result.toolName));
              if (executed && result.ok && outcome?.stateChanged === undefined &&
                  registry.get(result.toolName)?.metadata?.readOnly !== true) recovery.reset();
              if (executed && outcome?.category === "business" && outcome.status !== "succeeded" && outcome.stopToolCalls) {
                hitBudget = true;
                stoppedByBusiness = true;
                toolBudgetEndReason ??= `${result.toolName} 报告本轮无法安全继续${outcome.message ? `：${outcome.message}` : `：${normalizedOutput.slice(0, 1000)}`}`;
              }
              if (executed && registry.get(result.toolName)?.metadata?.readOnly !== true &&
                  outcome?.category === "business" && outcome.status !== "succeeded" &&
                  outcome.retryAdvice !== "safe" && outcome.message) {
                const count = lastFailure?.tool === result.toolName && lastFailure.message === outcome.message
                  ? lastFailure.count + 1 : 1;
                lastFailure = { tool: result.toolName, message: outcome.message, count };
                if (count >= 2) {
                  steeringHint = `[重复失败] ${result.toolName} 连续 ${count} 次返回同一业务错误。先核对状态和根因。没有新证据时报告阻碍，勿重复写入。`;
                }
              } else if (executed) {
                lastFailure = undefined;
              }
              if (isQuestionAnswered) {
                pendingUserMessages.push(normalizedOutput);
              }
              const endedAt = execRes.endedAt ?? Date.now();
              const endDef = registry.get(result.toolName);
              const matchedCall = toolCalls.find((c) => c.id === result.callId);
              const endDisplay = resolveToolEndDisplay(
                endDef,
                result.toolName,
                matchedCall?.rawArguments ?? "",
                result,
                normalizedOutput
              );
              await ctx.emit("agent:tool:end", {
                ...sidField,
                durationMs: Math.max(0, endedAt - execRes.startedAt),
                callId: result.callId,
                name: result.toolName,
                ok: result.ok,
                executed,
                readOnly:
                  endDef?.metadata?.readOnly === true &&
                  endDef?.interactive !== true,
                outcome: result.outcome,
                outputPreview: normalizedOutput.slice(0, 120),
                fullOutput: normalizedOutput,
                visibility: endDisplay.visibility,
                category: endDisplay.category,
                ...(endDisplay.display ? { display: endDisplay.display } : {}),
                ...(endDisplay.errorSummary ? { errorSummary: endDisplay.errorSummary } : {}),
                ...(result.artifacts && result.artifacts.length > 0
                  ? { artifactCount: result.artifacts.length }
                  : {})
              });
              append({
                role: "tool",
                toolCallId: result.callId,
                content: isQuestionAnswered
                  ? "已收到用户在 Questions 中的作答（详见下一条用户消息）。"
                  : normalizedOutput,
                ...(result.contentParts && result.contentParts.length > 0
                  ? { parts: result.contentParts }
                  : {}),
                // 保存工具名、执行状态与起止时间，供会话分析。
                toolName: result.toolName,
                toolStatus: result.ok ? "completed" : "error",
                toolOutcome: result.outcome,
                ...(execRes.subagentUsage?.length ? { subagentUsage: [...execRes.subagentUsage] } : {}),
                ...(result.outputReference
                  ? { toolOutputReference: result.outputReference }
                  : {}),
                time: { start: execRes.startedAt, end: endedAt },
                toolExecuted: executed
              });
            };

            let callIndex = 0;
            while (callIndex < toolCalls.length) {
              const call = toolCalls[callIndex]!;
              if (signal?.aborted || ctx.signal.aborted) {
                appendCancelledResults(callIndex);
                return finishTurn(
                  { status: "cancelled", reply: "", steps, toolCallsExecuted },
                  "用户已取消生成"
                );
              }

              if (budgetWrapupDone || hitBudget || (lastFailure?.count ?? 0) >= 4) {
                hitBudget = true;
                toolBudgetEndReason ??= "相同业务错误连续出现 4 次，停止重复调用";
                append({ role: "tool", toolCallId: call.id, toolName: call.name, toolStatus: "error", content: toolBudgetEndReason });
                callIndex += 1;
                continue;
              }
              if (toolCallsExecuted >= config.maxToolCalls) {
                hitBudget = true;
                toolBudgetEndReason = `已达到单轮工具调用上限 (${config.maxToolCalls} 次)`;
                append({
                  role: "tool",
                  toolCallId: call.id,
                  toolName: call.name,
                  toolStatus: "error",
                  content: `错误: 已超出单轮最大工具调用次数 (${config.maxToolCalls})，本轮不会再执行工具调用`
                });
                callIndex += 1;
                continue;
              }

              // 连续 2 个及以上只读工具自动并发执行（保留事件与消息顺序），写盘/命令/交互工具严格串行
              const isReadOnlyCall = (c: ToolCall): boolean => {
                const def = registry.get(c.name);
                return def?.metadata?.readOnly === true && def?.interactive !== true;
              };

              if (isReadOnlyCall(call)) {
                const batch: ToolCall[] = [];
                while (
                  callIndex + batch.length < toolCalls.length &&
                  batch.length < MAX_PARALLEL_READONLY_TOOLS &&
                  toolCallsExecuted + batch.length < config.maxToolCalls &&
                  isReadOnlyCall(toolCalls[callIndex + batch.length]!)
                ) {
                  batch.push(toolCalls[callIndex + batch.length]!);
                }

                if (batch.length >= 2) {
                  for (const item of batch) {
                    toolCallsExecuted += 1;
                    const startDisplay = resolveToolStartDisplay(
                      registry.get(item.name),
                      item.name,
                      item.rawArguments
                    );
                    await ctx.emit("agent:tool:start", {
                      ...sidField,
                      callId: item.id,
                      name: item.name,
                      rawArguments: item.rawArguments,
                      visibility: startDisplay.visibility,
                      category: startDisplay.category,
                      ...(startDisplay.display ? { display: startDisplay.display } : {})
                    });
                  }
                  const results = await Promise.all(batch.map((item) => executeSingleToolCall(item)));
                  for (let i = 0; i < batch.length; i += 1) {
                    await finalizeToolResult(results[i]!);
                  }
                  callIndex += batch.length;
                  continue;
                }
              }

              toolCallsExecuted += 1;
              const startDisplay = resolveToolStartDisplay(
                registry.get(call.name),
                call.name,
                call.rawArguments
              );
              await ctx.emit("agent:tool:start", {
                ...sidField,
                callId: call.id,
                name: call.name,
                rawArguments: call.rawArguments,
                visibility: startDisplay.visibility,
                category: startDisplay.category,
                ...(startDisplay.display ? { display: startDisplay.display } : {})
              });
              const singleRes = await executeSingleToolCall(call);
              await finalizeToolResult(singleRes);
              callIndex += 1;
            }

            for (const userMsg of pendingUserMessages) {
              append({ role: "user", content: userMsg });
              await ctx.emit("agent:question:answered", { ...sidField, content: userMsg });
            }
            await drainSteeredMessages();

            if (signal?.aborted) {
              return savePartialAndCancel();
            }
            blockedSteps = blockedCalls === toolCalls.length ? blockedSteps + 1 : 0;
            if (blockedSteps >= 4 || (lastFailure?.count ?? 0) >= 4) {
              hitBudget = true;
              stoppedByBusiness = true;
              toolBudgetEndReason ??= blockedSteps >= 4
                ? "连续 4 步只有被拦截的重复调用"
                : "相同业务错误连续出现 4 次，停止重复调用";
            }
            if (
              !hitBudget &&
              steps >= stepCeiling - 1 &&
              stepCeiling < config.maxDynamicSteps &&
              toolCallsExecuted < config.maxToolCalls &&
              progressEvents > lastProgressRevisionAtCheck &&
              blockedSteps === 0 &&
              (lastFailure?.count ?? 0) < 2
            ) {
              stepCeiling = Math.min(config.maxDynamicSteps, stepCeiling + 20);
              lastProgressRevisionAtCheck = progressEvents;
              budgetWarningInjected = false;
            }
            if (
              !hitBudget &&
              !budgetWrapupDone &&
              stepCeiling >= 3 &&
              steps === stepCeiling - 1 &&
              !signal?.aborted &&
              !ctx.signal.aborted
            ) {
              budgetWrapupDone = true;
              toolBudgetEndReason = `已达到单轮最大推理步数上限 (${stepCeiling} 步)`;
              budgetWrapupHint =
                `[步数上限收尾] ${toolBudgetEndReason}，之后的工具调用都不会执行。` +
                "请不要再调用工具，直接用一段简短文字回复用户：已完成的内容、工程目录与关键文件路径、尚未完成的事项、建议的下一步。";
              continue;
            }
            if (hitBudget) {
              const report = await handoff(toolBudgetEndReason ?? "工具调用额度已用完");
              if (report) return report;
              // 额度用尽后给模型一次机会输出交接摘要；此后任何工具调用都不会执行
              if (
                !budgetWrapupDone &&
                steps < stepCeiling &&
                !signal?.aborted &&
                !ctx.signal.aborted
              ) {
                budgetWrapupDone = true;
                budgetWrapupHint =
                  `[${stoppedByBusiness ? "工具阻断" : "工具额度收尾"}] ${toolBudgetEndReason}，之后的工具调用都不会执行。` +
                  "请不要再调用工具，直接用一段简短文字回复用户：已完成的内容、工程目录与关键文件路径、尚未完成的事项、建议的下一步。";
                continue;
              }
              return finishTurn(
                {
                  status: stoppedByBusiness ? "blocked" : "budget_exhausted",
                  reply:
                    (accumulatedReply + response.content).trim() ||
                    `${toolBudgetEndReason ?? "已达到单轮工具调用上限"}，停止继续执行。`,
                  steps,
                  toolCallsExecuted
                },
                toolBudgetEndReason
              );
            }
          }

          const report = await handoff("已达到单轮最大推理步数");
          if (report) return report;
          return finishTurn(
            {
              status: "budget_exhausted",
              reply:
                (accumulatedReply).trim() ||
                `已达到单轮最大推理步数上限 (${stepCeiling} 步)，停止继续执行。`,
              steps,
              toolCallsExecuted
            },
            `已达到单轮最大推理步数上限 (${stepCeiling} 步)`
          );
          } catch (err: unknown) {
            if (signal?.aborted || ctx.signal.aborted) {
              return savePartialAndCancel(getAttachedPartialToolCalls(err));
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            const report = await handoff(toolBudgetEndReason ??
              (err instanceof ModelRequestError ? err.summary : "本轮执行异常，无法继续自动处理"));
            if (report) return report;
            // 收尾总结这一步即使失败，终态仍是如实的服务上限，不升级为整轮报错
            if (toolBudgetEndReason !== undefined) {
              return finishTurn(
                {
                  status: stoppedByBusiness ? "blocked" : "budget_exhausted",
                  reply: `${toolBudgetEndReason}，停止继续执行。`,
                  steps,
                  toolCallsExecuted
                },
                `${toolBudgetEndReason}；收尾总结未能生成 (${errMsg})`
              );
            }
            session.recordTurnEnd?.({
              modelId: model.name,
              status: "error",
              endReason: errMsg,
              time: { start: turnStartedAt, end: Date.now() },
              ...(buildUsage() ? { usage: buildUsage() } : {})
            });
            await emitTurnEnd({
              status: "error",
              steps,
              toolCallsExecuted,
              error: errMsg,
              endReason: `模型请求异常: ${errMsg}`
            });
            throw err;
          } finally {
            activeSteeringQueues.delete(turnQueueKey);
          }
        }
      };
      ctx.provide(AgentRunnerKey, {
        steer(message, options) {
          const trimmed = message.trim();
          if (!trimmed) return false;
          const sid = options?.sessionId ?? session.getSessionId?.() ?? "default";
          const queue = activeSteeringQueues.get(sid);
          if (!queue) return false;
          queue.push(trimmed);
          return true;
        },
        async runTurn(input, signal, options) {
          const turnSignal = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
          ctx.signal.throwIfAborted();
          const id = Symbol();
          const run = () => runner.runTurn(input, turnSignal, options);
          const work = turnScope.run(id, () => session.withTurn ? session.withTurn(run, options?.sessionId) : run());
          turns.set(id, work);
          try {
            return await work;
          } finally {
            turns.delete(id);
          }
        }
      });
    },
    stop() {
      return stopTurns?.();
    }
  });
}
