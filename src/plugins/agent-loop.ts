/**
 * LinCode - Agent 循环插件 (agent-loop)
 *
 * 仅依赖契约 (ModelProviderKey, ToolRegistryKey, ToolExecutorKey, SessionServiceKey)，
 * 绝不导入具体模型、工具或存储实现。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { readdir } from "node:fs/promises";
import { estimateHistoryTokens } from "../context/compaction.ts";
import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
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
  AgentRunnerKey,
  AgentInstructionRegistryKey,
  CompactionServiceKey,
  ContextBuilderKey,
  ModeServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type AgentRunner,
  type AgentTurnOptions,
  type AgentTurnResult
} from "../contracts/services.ts";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelUsage
} from "../contracts/model.ts";
import type { ToolCall, ToolResult } from "../contracts/tool.ts";
import { extractPartialWriteCall, saveInterruptedWriteDraft } from "../tools/atomic-write.ts";

export interface AgentLoopPluginConfig {
  maxSteps: number;
  maxToolCalls: number;
  rootDir: string;
  workspaceStateDir: string;
}

const DEFAULT_MAX_STEPS = 80;
const DEFAULT_MAX_TOOL_CALLS = 200;
const MAX_PARALLEL_READONLY_TOOLS = 6;
const DOOM_LOOP_REPEAT_THRESHOLD = 3;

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

function normalizeToolCallSignature(call: ToolCall): string {
  const raw = call.rawArguments.trim();
  try {
    const parsed = JSON.parse(raw) as unknown;
    return `${call.name}::${JSON.stringify(parsed)}`;
  } catch {
    return `${call.name}::${raw}`;
  }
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
  return {
    id: "agent-loop",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [
      ModelProviderKey,
      ToolRegistryKey,
      ToolExecutorKey,
      SessionServiceKey,
      ContextBuilderKey
    ],
    optionalRequires: [ModeServiceKey, CompactionServiceKey, AgentInstructionRegistryKey],
    provides: [AgentRunnerKey],

    validateConfig(raw: unknown): AgentLoopPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxSteps =
        typeof r["maxSteps"] === "number" && r["maxSteps"] > 0 ? r["maxSteps"] : DEFAULT_MAX_STEPS;
      const maxToolCalls =
        typeof r["maxToolCalls"] === "number" && r["maxToolCalls"] > 0
          ? r["maxToolCalls"]
          : DEFAULT_MAX_TOOL_CALLS;
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      const workspaceStateDir = normalizeWorkspaceStateDir(
        typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined
      );
      return { maxSteps, maxToolCalls, rootDir, workspaceStateDir };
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
        "列举多个工具、插件、文件清单或对比项时，优先使用简洁的 Markdown 表格或紧凑分组展示。";

      const PLAN_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Plan 模式（只读分析与规划）：仅可执行只读检索与契约查询工具，" +
        "禁止修改文件、插件或执行终端命令。如需实施修改，请提示用户按 Tab 切换到 Build 模式。" +
        "读取 .docx/.xlsx/.pptx/.pdf 办公文档时优先调用 read_document；" +
        "当需要并行调研多个模块或隔离长上下文任务时，可调用 spawn_subagent / run_subagents_parallel。" +
        OUTPUT_FORMAT_SYSTEM_PROMPT;

      const BUILD_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Build 模式：允许修改工作区代码、新建/修改本地插件、更新 configs/*.json、" +
        "修改客户端代码以及通过 run_command 执行受控终端命令（如 npm run typecheck / npm test）。" +
        "读取办公文档（.docx/.xlsx/.pptx/.pdf）请使用 read_document；生成或转换 .md/.html/.docx/.xlsx/.pdf 文档请优先使用 export_document / convert_document。" +
        "重要事实核验原则：严禁仅凭历史对话记忆直接断言文件是否存在或内容是什么；每次回答文件是否存在、目录内容或确认用户关于文件增删的反馈前，必须先调用 list_files / read_file / glob 实时核对磁盘后再作答。" +
        "需要删除工作区文件或中间产物时，应优先使用结构化工具 delete_path 指定明确路径，禁止拼接 cd/未展开变量/通配符执行递归删除，且严禁在未经用户明确授权下尝试提权。" +
        "构建或修改插件（Creator Mode）时必须严格遵守 LinCode 插件契约（参考 docs/PLUGIN_BUILDING_GUIDE.md 与 src/sdk.ts，" +
        "原生插件需声明 id/version/apiVersion/requires/provides/activate 并通过 ctx.onDispose 登记清理；" +
        "DSH 风格插件需导出 name/inject/apply 并使用 ctx.effect）。" +
        "推荐闭环流程：先调用 inspect_plugin_contracts 查询契约，用 scaffold_plugin 在 .lincode/plugins/ 下生成骨架并用 edit_file/write_file 定制逻辑，" +
        "随后调用 validate_plugin 与 mount_plugin 直接完成类型/契约校验并热挂载生效（支持修改后事务性热重载与立即调用验证）。" +
        "当需要并行调研多个模块或隔离长上下文任务时，可调用 spawn_subagent / run_subagents_parallel。" +
        OUTPUT_FORMAT_SYSTEM_PROMPT;

      const IGNORE_SNAPSHOT_ENTRIES = new Set([".git", ".lincode", config.workspaceStateDir, "node_modules"]);
      let lastWorkspaceEntries: Set<string> | undefined;
      let checkedInitialRestore = false;

      const snapshotWorkspaceTopLevel = async (): Promise<Set<string> | undefined> => {
        try {
          const items = await readdir(config.rootDir);
          return new Set(items.filter((name) => !IGNORE_SNAPSHOT_ENTRIES.has(name)));
        } catch {
          return undefined;
        }
      };

      ctx.on("session:switched", () => {
        lastWorkspaceEntries = undefined;
        checkedInitialRestore = false;
      });
      ctx.on("session:cleared", () => {
        lastWorkspaceEntries = undefined;
        checkedInitialRestore = false;
      });
      ctx.on("session:active-deleted", () => {
        lastWorkspaceEntries = undefined;
        checkedInitialRestore = false;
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
          const activeSessionId = session.getSessionId?.();
          const trimmed = userInput.trim();
          const hasAttachments =
            turnOptions?.attachments !== undefined && turnOptions.attachments.length > 0;
          if (trimmed === "" && !hasAttachments) {
            throw new Error("用户输入不能为空");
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

          // 判断本轮之前是否已有历史消息（恢复的会话），并对比工作区外部变动
          const preHistory = session.getHistory();
          const hasRestoredHistory = !checkedInitialRestore && preHistory.some((m) => m.role !== "system");
          checkedInitialRestore = true;

          const currentEntries = await snapshotWorkspaceTopLevel();
          let workspaceDeltaHint: string | undefined;
          if (lastWorkspaceEntries && currentEntries) {
            const added = [...currentEntries].filter((x) => !lastWorkspaceEntries!.has(x));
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
            loadWorkspaceInstructions(config.rootDir, undefined, config.workspaceStateDir),
            buildAtFileContextHint(config.rootDir, trimmed)
          ]);

          append({
            role: "user",
            content: effectiveUserContent,
            ...(materializedParts && materializedParts.length > 0
              ? { parts: materializedParts }
              : {})
          });
          await ctx.emit("agent:turn:start", { userInput: effectiveUserContent });

          let steps = 0;
          let toolCallsExecuted = 0;
          let totalPromptTokens = 0;
          let totalCompletionTokens = 0;
          let hasUsage = false;
          let emptyReplyRetries = 0;
          let emptyLengthRetries = 0;
          let nextMaxTokens: number | undefined;
          let lengthContinueRetries = 0;
          let modelTimeoutRetries = 0;
          let contextOverflowRetries = 0;
          let budgetWarningInjected = false;
          let lastToolSignature = "";
          let consecutiveSameToolCount = 0;
          let accumulatedReply = "";
          let stepStreamedText = "";
          let emptyReplyHint: string | undefined;
          let steeringHint: string | undefined;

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

          const buildUsage = (): ModelUsage | undefined =>
            hasUsage
              ? {
                  promptTokens: totalPromptTokens,
                  completionTokens: totalCompletionTokens,
                  totalTokens: totalPromptTokens + totalCompletionTokens
                }
              : undefined;

          const emitTurnEnd = async (payload: {
            status: AgentTurnResult["status"] | "error";
            steps: number;
            toolCallsExecuted: number;
            error?: string | undefined;
            endReason?: string | undefined;
          }): Promise<ModelUsage | undefined> => {
            lastWorkspaceEntries = await snapshotWorkspaceTopLevel();
            const usage = buildUsage();
            await ctx.emit("agent:turn:end", {
              status: payload.status,
              steps: payload.steps,
              toolCallsExecuted: payload.toolCallsExecuted,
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

          const runModelStep = async (req: ModelRequest, step: number): Promise<ModelResponse> => {
            stepStreamedText = "";
            if (typeof model.completeStream === "function") {
              let finalResponse: ModelResponse | undefined;
              for await (const ev of model.completeStream(req)) {
                if (ev.type === "reasoning_delta") {
                  await ctx.emit("agent:reasoning:delta", { delta: ev.delta, step });
                } else if (ev.type === "text_delta") {
                  stepStreamedText += ev.delta;
                  await ctx.emit("agent:text:delta", { delta: ev.delta, step });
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
              await ctx.emit("agent:reasoning:delta", { delta: res.reasoningContent, step });
            }
            if (res.content.length > 0) {
              stepStreamedText = res.content;
              await ctx.emit("agent:text:delta", { delta: res.content, step });
            }
            return res;
          };

          try {
          while (steps < config.maxSteps) {
            if (signal?.aborted || ctx.signal.aborted) {
              return savePartialAndCancel();
            }

            steps += 1;
            await ctx.emit("agent:step:start", { step: steps });
            await compactionService?.compactIfNeeded(activeSessionId, signal);
            const baseMessages = contextBuilder.buildMessages(session.getHistory(), {
              sessionId: activeSessionId
            });
            const mode = modeService?.getMode();
            const modePrompt =
              mode === "build"
                ? BUILD_MODE_SYSTEM_PROMPT
                : mode === "plan"
                  ? PLAN_MODE_SYSTEM_PROMPT
                  : undefined;
            // 接近预算尾声时注入软提醒（参考主流 Agent 优雅收尾机制），引导模型完成关键验证并输出接力摘要
            let budgetRunwayHint: string | undefined;
            const remainingSteps = config.maxSteps - steps;
            const remainingTools = config.maxToolCalls - toolCallsExecuted;
            if (
              !budgetWarningInjected &&
              ((config.maxSteps >= 6 && remainingSteps <= 2) ||
                (config.maxToolCalls >= 10 && remainingTools <= 5))
            ) {
              budgetWarningInjected = true;
              budgetRunwayHint =
                `[预算收尾提醒] 当前本轮剩余约 ${remainingSteps} 步推理 / ${remainingTools} 次工具调用。` +
                "请优先收口当前关键文件修改与验证；若仍有后续步骤，请清晰列出已完成项与下一步计划，方便用户直接回复「继续」无缝接力。";
            }

            const transientSystems = [
              modePrompt,
              workspaceInstructions,
              atFileContext,
              restoredHint,
              workspaceDeltaHint,
              emptyReplyHint,
              steeringHint,
              budgetRunwayHint
            ]
              .filter((text): text is string => typeof text === "string" && text.length > 0)
              .map((content) => ({ role: "system" as const, content }));
            emptyReplyHint = undefined;
            steeringHint = undefined;
            const messages = [...transientSystems, ...baseMessages];
            if (instructionRegistry) {
              const available = model.contextWindow === undefined
                ? 6_000
                : model.contextWindow - (model.maxOutputTokens ?? 2048) - estimateHistoryTokens(messages);
              const instructions = await instructionRegistry.collect({
                sessionId: activeSessionId ?? "default",
                mode: mode ?? "build",
                input: userInput,
                signal
              }, Math.min(6_000, available));
              if (signal?.aborted) return savePartialAndCancel();
              const insertAt = transientSystems.length + baseMessages.filter((message) => message.role === "system").length;
              messages.splice(insertAt, 0, ...instructions.map((content) => ({ role: "system" as const, content })));
            }
            await ctx.emit("agent:prompt:built", {
              step: steps,
              messageCount: messages.length,
              systemPrompts: messages.filter((m) => m.role === "system").map((m) => m.content),
              toolNames: registry.list().map((t) => t.name)
            });
            let response: ModelResponse;
            const stepStartedAt = Date.now();
            const maxTokens = nextMaxTokens;
            try {
              response = await runModelStep(
                {
                  messages,
                  tools: registry.listSpecs(),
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
                    tools: registry.listSpecs(),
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
            await ctx.emit("agent:step:end", {
              step: steps,
              replyPreview: response.content.slice(0, 160),
              toolCallCount: response.toolCalls?.length ?? 0,
              usage: response.usage
            });

            if (response.usage) {
              hasUsage = true;
              totalPromptTokens += response.usage.promptTokens;
              totalCompletionTokens += response.usage.completionTokens;
              compactionService?.recordUsage(activeSessionId ?? "default", response.usage);
            }

            const toolCalls = response.toolCalls ?? [];
            if (toolCalls.length === 0 && response.content.trim() === "") {
              if (response.finishReason === "length") {
                if (emptyLengthRetries < 2 && steps < config.maxSteps) {
                  emptyLengthRetries += 1;
                  const used = response.usage?.completionTokens ?? maxTokens ?? 16_384;
                  nextMaxTokens = Math.min(model.maxOutputTokens ?? 65_536, Math.max(32_768, used * 2));
                  emptyReplyHint =
                    "[系统提示] 上一步已耗尽输出 Token，未返回正文或工具调用。请缩短推理并直接给出接下来的操作或简明答复。";
                  continue;
                }
                if (accumulatedReply.trim() === "") {
                  throw new Error("模型耗尽输出 Token，未返回可见文本或工具调用");
                }
              } else if (toolCallsExecuted > 0 && emptyReplyRetries < 1 && steps < config.maxSteps) {
                emptyReplyRetries += 1;
                emptyReplyHint =
                  "[系统提示] 工具已执行完毕，但上一轮未返回可见文本。请直接根据已有工具结果向用户总结作答，不要输出空内容。";
                continue;
              }
            }
            nextMaxTokens = undefined;

            if (signal?.aborted) {
              return savePartialAndCancel();
            }
            stepStreamedText = "";
            append({
              role: "assistant",
              content: response.content,
              toolCalls: response.toolCalls,
              ...(response.usage ? { usage: response.usage } : {}),
              // 保存推理文本、模型标识、结束原因与起止时间，供会话分析。
              ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}),
              modelId: model.name,
              finishReason: response.finishReason,
              time: { start: stepStartedAt, end: Date.now() }
            });

            if (toolCalls.length === 0) {
              if (
                response.finishReason === "length" &&
                response.content.trim() !== "" &&
                lengthContinueRetries < 3 &&
                steps < config.maxSteps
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
                  content: "错误: 执行已取消"
                });
              }
            };

            let hitBudget = false;
            const pendingUserMessages: string[] = [];

            const executeSingleToolCall = async (
              call: ToolCall
            ): Promise<{ result: ToolResult; normalizedOutput: string; isQuestionAnswered: boolean; startedAt: number }> => {
              const startedAt = Date.now();
              // 残缺文件保护：当模型因 max_tokens (length) 截断而产生写盘或半截 JSON 工具调用时，
              // 拦截落盘并将已生成片段抢救至 .lincode/interrupted-writes/，避免覆盖产生损坏文件。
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
                    output: truncatedOut
                  },
                  normalizedOutput: truncatedOut,
                  isQuestionAnswered: false,
                  startedAt
                };
              }

              let result: ToolResult;
              try {
                result = await executor.execute(call, signal);
              } catch (err: unknown) {
                // 执行器异常也必须转成结构化 tool 结果，保证 assistant toolCalls 成对闭合。
                const message = err instanceof Error ? err.message : String(err);
                result = {
                  callId: call.id,
                  toolName: call.name,
                  ok: false,
                  output: `错误: 工具执行异常: ${message}`
                };
              }
              const normalizedOutput =
                result.output.trim() === ""
                  ? result.ok
                    ? "(工具执行成功，无输出内容)"
                    : "错误: 工具执行失败且未返回具体信息"
                  : result.output;
              const isQuestionAnswered =
                result.toolName === "question" &&
                result.ok &&
                normalizedOutput.startsWith("# Questions\n");
              return { result, normalizedOutput, isQuestionAnswered, startedAt };
            };

            const finalizeToolResult = async (
              call: ToolCall,
              execRes: { result: ToolResult; normalizedOutput: string; isQuestionAnswered: boolean; startedAt: number }
            ): Promise<void> => {
              const { result, normalizedOutput, isQuestionAnswered } = execRes;
              if (isQuestionAnswered) {
                pendingUserMessages.push(normalizedOutput);
              }
              await ctx.emit("agent:tool:end", {
                callId: result.callId,
                name: result.toolName,
                ok: result.ok,
                outputPreview: normalizedOutput.slice(0, 120),
                fullOutput: normalizedOutput,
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
                time: { start: execRes.startedAt, end: Date.now() }
              });

              // Doom-Loop 重复调用检测：连续 3 次以完全相同参数调用同一工具时注入纠偏提示
              const sig = normalizeToolCallSignature(call);
              if (sig === lastToolSignature) {
                consecutiveSameToolCount += 1;
                if (consecutiveSameToolCount >= DOOM_LOOP_REPEAT_THRESHOLD) {
                  steeringHint =
                    `[防死循环提示] 你已连续 ${consecutiveSameToolCount} 次以完全相同的参数调用 '${call.name}'。` +
                    "请不要继续重复相同调用，改为直接分析已有输出、调整参数或切换其他工具推进任务。";
                }
              } else {
                lastToolSignature = sig;
                consecutiveSameToolCount = 1;
              }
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

              if (toolCallsExecuted >= config.maxToolCalls) {
                hitBudget = true;
                append({
                  role: "tool",
                  toolCallId: call.id,
                  toolName: call.name,
                  toolStatus: "error",
                  content: `错误: 已超出单轮最大工具调用次数 (${config.maxToolCalls})`
                });
                callIndex += 1;
                continue;
              }

              // 连续 2 个及以上只读工具自动并发执行（保留事件与消息顺序），写盘/命令/交互工具严格串行
              const isReadOnlyCall = (c: ToolCall): boolean => {
                const def = registry.get(c.name);
                return def?.metadata?.readOnly === true && def.interactive !== true;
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
                    await ctx.emit("agent:tool:start", {
                      callId: item.id,
                      name: item.name,
                      rawArguments: item.rawArguments
                    });
                  }
                  const results = await Promise.all(batch.map((item) => executeSingleToolCall(item)));
                  for (let i = 0; i < batch.length; i += 1) {
                    await finalizeToolResult(batch[i]!, results[i]!);
                  }
                  callIndex += batch.length;
                  continue;
                }
              }

              toolCallsExecuted += 1;
              await ctx.emit("agent:tool:start", {
                callId: call.id,
                name: call.name,
                rawArguments: call.rawArguments
              });
              const singleRes = await executeSingleToolCall(call);
              await finalizeToolResult(call, singleRes);
              callIndex += 1;
            }

            for (const userMsg of pendingUserMessages) {
              append({ role: "user", content: userMsg });
              await ctx.emit("agent:question:answered", { content: userMsg });
            }

            if (signal?.aborted) {
              return savePartialAndCancel();
            }
            if (hitBudget) {
              return finishTurn(
                {
                  status: "budget_exhausted",
                  reply: `已达到单轮工具调用上限 (${config.maxToolCalls} 次)，停止继续执行。`,
                  steps,
                  toolCallsExecuted
                },
                `已达到单轮工具调用上限 (${config.maxToolCalls} 次)`
              );
            }
          }

          return finishTurn(
            {
              status: "budget_exhausted",
              reply: `已达到单轮最大推理步数上限 (${config.maxSteps} 步)，停止继续执行。`,
              steps,
              toolCallsExecuted
            },
            `已达到单轮最大推理步数上限 (${config.maxSteps} 步)`
          );
          } catch (err: unknown) {
            if (signal?.aborted || ctx.signal.aborted) {
              return savePartialAndCancel(getAttachedPartialToolCalls(err));
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            await emitTurnEnd({
              status: "error",
              steps,
              toolCallsExecuted,
              error: errMsg,
              endReason: `模型请求异常: ${errMsg}`
            });
            throw err;
          }
        }
      };
      ctx.provide(AgentRunnerKey, {
        async runTurn(input, signal, options) {
          const turnSignal = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
          ctx.signal.throwIfAborted();
          const id = Symbol();
          const run = () => runner.runTurn(input, turnSignal, options);
          const work = turnScope.run(id, () => session.withTurn ? session.withTurn(run) : run());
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
  };
}
