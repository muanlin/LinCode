/**
 * LinCode - P6-4 基础上下文预算与投影插件 (context-basic)
 *
 * 职责：
 * 1. 不修改 SessionService 中保存的原始完整历史，仅生成发往模型的裁剪视图；
 * 2. 始终保留系统消息 (system)；
 * 3. 截断过长的历史工具输出；
 * 4. 裁剪旧消息时，以“完整交互组”为单位（不切断 assistant toolCalls 与对应的 tool 结果）。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CompactionServiceKey,
  ContextBuilderKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolRegistryKey,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ChatMessage, ModelProvider } from "../contracts/model.ts";
import { computeDynamicContextBudget, resolveModelContextSpecs } from "../model/model-specs.ts";
import { formatCompactionSummaryMessage, microPruneOldToolOutputs } from "../context/compaction.ts";
import { normalizeToolCallSignature } from "../runtime/tool-signature.ts";

export interface BasicContextConfig {
  /** 显式固定最大消息数（省略时随当前模型上下文窗口动态放大，避免长任务提前失忆） */
  maxMessages?: number | undefined;
  maxToolOutputChars: number;
  /** 启用历史工具输出压缩时保留最近的工具调用组数。 */
  recentToolGroups?: number | undefined;
  historicalToolChars?: number | undefined;
  /** 历史工具调用参数（assistant.toolCalls.rawArguments）的最大保留字符数；超出时替换为合法 JSON 摘要桩。 */
  historicalToolArgChars?: number | undefined;
  /** 历史助手推理内容（assistant.reasoningContent）的最大保留字符数；保留非空首尾摘要以兼容思考链协议。 */
  historicalReasoningChars?: number | undefined;
  /** 历史压缩分桶步长（默认 1；设为 4 等正整数时按桶冻结历史前缀，提高模型 KV Prefix Cache 命中率）。 */
  historicalBatchSize?: number | undefined;
  /** 显式固定最大字符数（省略时随模型上下文窗口动态计算） */
  maxTotalChars?: number | undefined;
  /** 未启用显式 historical* 压缩时，自动对更早的超长工具输出做非破坏性微折叠（默认开启） */
  microPruneOldTools?: boolean | undefined;
}

const DEFAULT_MAX_MESSAGES = 120;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 12_000;
const DEFAULT_MAX_TOTAL_CHARS = 240_000;

function estimateMessageChars(msg: ChatMessage): number {
  let chars = msg.content.length + (msg.reasoningContent?.length ?? 0);
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + tc.rawArguments.length;
    }
  }
  return chars;
}

// 提示来源于执行器回执。保留失败类别与写入状态，避免长输出截断后误重放。
function recoveryNote(msg: ChatMessage): string {
  const outcome = msg.toolOutcome;
  if (msg.toolStatus !== "error" && msg.toolStatus !== "cancelled" && (!outcome || outcome.status === "succeeded")) return "";
  const changed = outcome?.stateChanged === undefined ? "unknown" : String(outcome.stateChanged);
  return "[工具状态 " + [msg.toolStatus, outcome?.category, outcome?.status, outcome?.retryAdvice, "stateChanged=" + changed]
    .filter(Boolean).join(" ") + "] " + (outcome?.message?.slice(0, 360) ?? "") + "\n";
}

function projectMessage(
  msg: ChatMessage,
  maxToolOutputChars: number,
  pruneFn?: (content: string, maxChars: number) => string
): ChatMessage {
  if (msg.role === "tool" && msg.content.length > maxToolOutputChars) {
    if (pruneFn) {
      return {
        ...msg,
        content: recoveryNote(msg) + pruneFn(msg.content, maxToolOutputChars)
      };
    }
    return {
      ...msg,
      content: recoveryNote(msg) + `${msg.content.slice(0, maxToolOutputChars)}\n... [历史工具输出已截断，原文共 ${msg.content.length} 字符]`
    };
  }
  return { ...msg };
}

const PRESERVED_ARG_KEYS = new Set([
  "projectDir",
  "expectedVersion",
  "baseVersion",
  "dryRun",
  "designId",
  "planId",
  "draftId",
  "doc",
  "action",
  "net",
  "query",
  "lcsc",
  "path",
  "filePath",
  "save",
  "saveReport",
  "runClientChecks",
  "mode",
  "domain"
]);

function compactHistoricalToolArguments(toolName: string, rawArguments: string, maxChars: number): string {
  if (rawArguments.length <= maxChars) return rawArguments;
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const kept: Record<string, unknown> = Object.create(null);
      const priority = (key: string) => /^(expectedVersion|baseVersion|action|dryRun|projectDir)$/.test(key) ? 2 : Number(PRESERVED_ARG_KEYS.has(key));
      for (const [k, v] of Object.entries(record).sort(([a], [b]) => priority(b) - priority(a))) {
        const serialized = JSON.stringify(v);
        if (PRESERVED_ARG_KEYS.has(k) && serialized !== undefined && serialized.length <= 160) {
          kept[k] = v;
        } else if (serialized !== undefined && serialized.length <= 64) {
          kept[k] = v;
        }
        if (JSON.stringify(kept).length > Math.max(maxChars, 160)) delete kept[k];
      }
      const summary = JSON.stringify(kept);
      if (summary.length <= Math.max(maxChars, 160)) {
        return summary;
      }
    }
  } catch {
    // 非法 JSON 参数回退到最小合法空对象
  }
  void toolName;
  return "{}";
}

function projectHistoricalAssistant(
  msg: ChatMessage,
  historicalToolArgChars?: number,
  historicalReasoningChars?: number,
  registry?: ToolRegistry
): ChatMessage {
  let next: ChatMessage = { ...msg };
  if (historicalToolArgChars !== undefined && msg.toolCalls?.length) {
    let changed = false;
    const compactedCalls = msg.toolCalls.map((tc) => {
      const compacted = compactHistoricalToolArguments(tc.name, tc.rawArguments, historicalToolArgChars);
      if (compacted !== tc.rawArguments) {
        const schema = registry?.get(tc.name)?.parameters;
        const kept: unknown = JSON.parse(compacted);
        if (schema && kept && typeof kept === "object") {
          const missing = schema.required?.some(key => !Object.hasOwn(kept, key)) ||
            (schema.anyOf?.length && !schema.anyOf.some(group => group.required.every(key => Object.hasOwn(kept, key))));
          // 避免把只有 goal 的计划、只有目录的脚本等残缺历史当作示例。
          const preview = "dryRun" in kept && kept.dryRun === true;
          if (missing || preview) {
            try {
              const full: unknown = JSON.parse(tc.rawArguments);
              if (full && typeof full === "object" && tc.rawArguments.length <= 4 * historicalToolArgChars) return tc;
            } catch { /* 原始参数本身无效时仍按摘要显示 */ }
          }
        }
        changed = true;
      }
      return compacted !== tc.rawArguments ? { ...tc, rawArguments: compacted } : tc;
    });
    if (changed) {
      next = { ...next, toolCalls: compactedCalls, content: next.content + "\n[历史调用仅保留部分参数，重新调用须按当前工具定义填写完整字段。]" };
    }
  }
  if (
    historicalReasoningChars !== undefined &&
    msg.reasoningContent &&
    msg.reasoningContent.length > historicalReasoningChars
  ) {
    const head = Math.ceil(historicalReasoningChars / 2);
    const tail = Math.floor(historicalReasoningChars / 2);
    next = {
      ...next,
      reasoningContent: `${msg.reasoningContent.slice(0, head)}\n...[历史推理已精简，原文 ${msg.reasoningContent.length} 字符]...\n${tail ? msg.reasoningContent.slice(-tail) : ""}`
    };
  }
  return next;
}

function projectHistoricalTool(msg: ChatMessage, maxChars: number): ChatMessage {
  if (msg.role !== "tool" || msg.content.length <= maxChars) return { ...msg };
  const head = Math.ceil(maxChars / 2);
  const tail = Math.floor(maxChars / 2);
  const failure = recoveryNote(msg);
  // 保留已核验快照的版本和翻页位置，不能把截断的结构当成可复制的写入参数。
  if (maxChars >= 160 && msg.content.startsWith("{")) {
    try {
      const value: unknown = JSON.parse(msg.content);
      if (value && typeof value === "object" && "runId" in value && typeof value.runId === "string" && "stage" in value) {
        // 历史派工摘要只描述当时状态，下一次操作仍须以最新回执为准。
        const state: Record<string, unknown> = { historical: true };
        for (const [key, field] of Object.entries(value)) {
          if (/^(runId|revision|stage|status|ok|nextRole|projectDir)$/.test(key) &&
              ["string", "number", "boolean"].includes(typeof field)) state[key] = field;
          if (/^(openIssues|advisories|blockers)$/.test(key) && Array.isArray(field)) state[key + "Count"] = field.length;
        }
        if (JSON.stringify(state).length <= maxChars) {
          const outcome = "outcome" in value ? value.outcome : undefined;
          if (outcome && typeof outcome === "object" && "summary" in outcome && typeof outcome.summary === "string") {
            const room = maxChars - JSON.stringify(state).length - 16;
            if (room > 8) state.summary = outcome.summary.length > room ? outcome.summary.slice(0, room - 1) + "…" : outcome.summary;
          }
          if ("actions" in value && Array.isArray(value.actions) &&
              JSON.stringify({ ...state, actions: value.actions }).length <= maxChars) state.actions = value.actions;
          if (JSON.stringify(state).length <= maxChars) return { ...msg, content: failure + JSON.stringify(state) };
        }
      }
      if (msg.toolStatus === "completed" && value && typeof value === "object" && "baseVersion" in value && typeof value.baseVersion === "string") {
        const metadata = Object.fromEntries(Object.entries(value).filter(([k, v]) =>
          /^(baseVersion|ok|dryRun|saved|committed|unit|partial|nextOffset)$/.test(k) &&
          (typeof v === "boolean" || typeof v === "number" || typeof v === "string")));
        const header = JSON.stringify(metadata);
        if (header.length <= maxChars) {
          const start = msg.content.indexOf('"baseVersion"');
          if (start + value.baseVersion.length + 16 > head) {
            return { ...msg, content: failure + header + "\n[历史回执摘要，需核对当前版本及原始完整参数]" };
          }
        }
      }
    } catch { /* 仅完整 JSON 可提取版本 */ }
  }
  return {
    ...msg,
    content: `${failure}\n${msg.content.slice(0, head)}\n... [历史工具输出已省略，原文共 ${msg.content.length} 字符] ...\n${tail ? msg.content.slice(-tail) : ""}`
  };
}

// 只引用本轮发送副本里仍可见、同一路径且逐行相同的内容。重新读取仍照常执行。
function foldRepeatedReads(dialog: ChatMessage[]): void {
  const files = new Map<string, Map<number, string>>();
  const paths = new Map<string, string>();
  for (const [i, message] of dialog.entries()) {
    if (message.role === "user") files.clear();
    if (message.role === "assistant") {
      paths.clear();
      for (const call of message.toolCalls ?? []) {
        if (call.name !== "read_file") continue;
        try {
          const args: unknown = JSON.parse(call.rawArguments);
          if (args && typeof args === "object" && "path" in args && typeof args.path === "string") paths.set(call.id, args.path);
        } catch { /* 无法确认路径时保留全文 */ }
      }
    }
    if (message.role !== "tool" || !message.toolCallId) continue;
    const path = paths.get(message.toolCallId);
    if (!path) continue;
    const seen = files.get(path) ?? new Map<number, string>();
    files.set(path, seen);
    const lines = message.content.split("\n");
    const output: string[] = [];
    let start = 0, end = 0;
    const flush = () => {
      if (start) output.push("[第 " + start + "-" + end + " 行与上文同文件相同]");
      start = 0;
    };
    for (const line of lines) {
      const n = Number(/^(\d+)\t/.exec(line)?.[1]);
      if (n && seen.get(n) === line) {
        if (start && n !== end + 1) flush();
        start ||= n;
        end = n;
      } else {
        flush();
        if (n) seen.set(n, line);
        output.push(line);
      }
    }
    flush();
    const content = output.join("\n");
    if (content.length < message.content.length) dialog[i] = { ...message, content };
  }
}

function* groupsFromNewest(messages: readonly ChatMessage[]): Generator<readonly ChatMessage[]> {
  let end = messages.length;
  while (end > 0) {
    let start = end - 1;
    while (start >= 0 && messages[start]?.role === "tool") {
      start -= 1;
    }
    const candidate = messages[start];
    if (candidate?.role === "assistant" && candidate.toolCalls?.length) {
      yield messages.slice(start, end);
    } else {
      // Match the forward grouping rule for tool messages without a preceding call.
      for (let i = end - 1; i >= Math.max(start, 0); i -= 1) {
        yield [messages[i]!];
      }
    }
    end = start;
  }
}

export function createBasicContextPlugin(): PluginDefinition<BasicContextConfig> {
  return definePlugin({
    id: "context-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "上下文预算裁剪",
    description: "按模型窗口动态投影历史消息并提升前缀缓存命中率。",
    category: "core",
    optionalRequires: [CompactionServiceKey, SessionServiceKey, ModelProviderKey, ToolRegistryKey],
    provides: [ContextBuilderKey],

    validateConfig(raw: unknown): BasicContextConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxMessages =
        typeof r["maxMessages"] === "number" && r["maxMessages"] > 0
          ? Math.floor(r["maxMessages"])
          : undefined;
      const maxToolOutputChars =
        typeof r["maxToolOutputChars"] === "number" && r["maxToolOutputChars"] > 0
          ? Math.floor(r["maxToolOutputChars"])
          : DEFAULT_MAX_TOOL_OUTPUT_CHARS;
      const maxTotalChars =
        typeof r["maxTotalChars"] === "number" && r["maxTotalChars"] > 0
          ? Math.floor(r["maxTotalChars"])
          : undefined;
      const historicalToolChars =
        typeof r["historicalToolChars"] === "number" && Number.isFinite(r["historicalToolChars"]) && r["historicalToolChars"] >= 1
          ? Math.floor(r["historicalToolChars"]) : undefined;
      const historicalToolArgChars =
        typeof r["historicalToolArgChars"] === "number" && Number.isFinite(r["historicalToolArgChars"]) && r["historicalToolArgChars"] >= 1
          ? Math.floor(r["historicalToolArgChars"]) : undefined;
      const historicalReasoningChars =
        typeof r["historicalReasoningChars"] === "number" && Number.isFinite(r["historicalReasoningChars"]) && r["historicalReasoningChars"] >= 1
          ? Math.floor(r["historicalReasoningChars"]) : undefined;
      const historicalBatchSize =
        typeof r["historicalBatchSize"] === "number" && Number.isFinite(r["historicalBatchSize"]) && r["historicalBatchSize"] >= 1
          ? Math.floor(r["historicalBatchSize"]) : 1;
      const recentToolGroups =
        typeof r["recentToolGroups"] === "number" && Number.isFinite(r["recentToolGroups"]) && r["recentToolGroups"] >= 0
          ? Math.floor(r["recentToolGroups"]) : 3;
      return {
        maxMessages,
        maxToolOutputChars,
        maxTotalChars,
        historicalToolChars,
        historicalToolArgChars,
        historicalReasoningChars,
        historicalBatchSize,
        recentToolGroups
      };
    },

    activate(ctx, config) {
      const compaction = ctx.getOptional(CompactionServiceKey);
      const session = ctx.getOptional(SessionServiceKey);
      let activeModel: ModelProvider | undefined = ctx.getOptional(ModelProviderKey);

      ctx.on<{ provider?: ModelProvider }>("model:switched", (ev) => {
        if (ev.provider) {
          activeModel = ev.provider;
        }
      });

      const resolveDynamicLimits = (): { maxMessages: number; maxTotalChars: number } => {
        if (config.maxMessages !== undefined && config.maxTotalChars !== undefined) {
          return {
            maxMessages: config.maxMessages,
            maxTotalChars: config.maxTotalChars
          };
        }
        if (activeModel) {
          const spec = resolveModelContextSpecs(activeModel.name, {
            contextWindow: activeModel.contextWindow,
            maxOutputTokens: activeModel.maxOutputTokens
          });
          const dynamic = computeDynamicContextBudget(spec);
          return {
            maxMessages: config.maxMessages ?? dynamic.recommendedMaxMessages,
            maxTotalChars: config.maxTotalChars ?? dynamic.recommendedMaxTotalChars
          };
        }
        return {
          maxMessages: config.maxMessages ?? DEFAULT_MAX_MESSAGES,
          maxTotalChars: config.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS
        };
      };

      ctx.provide(ContextBuilderKey, {
        buildMessages(
          history: readonly ChatMessage[],
          options?: { sessionId?: string | undefined }
        ): ChatMessage[] {
          const systemMsgs: ChatMessage[] = [];
          const rawDialogMsgs: ChatMessage[] = [];

          for (const msg of history) {
            if (msg.role === "system") {
              systemMsgs.push({ ...msg });
            } else {
              rawDialogMsgs.push(msg);
            }
          }

          const sessionId = options?.sessionId ?? session?.getSessionId?.() ?? "default";
          const compactState = compaction?.getState(sessionId);
          let activeDialogRaw = rawDialogMsgs;

          if (
            compactState &&
            compactState.compactedUpToIndex > 0 &&
            compactState.compactedUpToIndex <= rawDialogMsgs.length
          ) {
            systemMsgs.push(
              formatCompactionSummaryMessage(
                compactState.summary,
                compactState.compactedMessageCount
              )
            );
            activeDialogRaw = rawDialogMsgs.slice(compactState.compactedUpToIndex);
          }

          const pruneFn = compaction ? compaction.pruneToolContent.bind(compaction) : undefined;
          const { maxMessages, maxTotalChars } = resolveDynamicLimits();
          const budget = Math.max(1, maxMessages - systemMsgs.length);
          const systemChars = systemMsgs.reduce((sum, m) => sum + estimateMessageChars(m), 0);
          const kept: ChatMessage[][] = [];
          let used = 0;
          let usedChars = systemChars;

          const latestUser = activeDialogRaw.findLast((message) => message.role === "user");
          let latestUserKept = false;
          const allGroupsFromNewest = [...groupsFromNewest(activeDialogRaw)];
          const totalToolGroups = allGroupsFromNewest.reduce(
            (count, g) => count + (g[0]?.role === "assistant" && !!g[0].toolCalls?.length ? 1 : 0),
            0
          );
          const recentLimit = config.recentToolGroups ?? 3;
          const batchSize = config.historicalBatchSize ?? 1;
          const rawHistoricalCount = Math.max(0, totalToolGroups - recentLimit);
          // 分桶锚定压缩：每累计 batchSize 个历史工具组才推进一次压缩边界，避免每轮改写前缀破坏 KV Prefix Cache
          const historicalCutoff = batchSize > 1
            ? Math.floor(rawHistoricalCount / batchSize) * batchSize
            : rawHistoricalCount;
          const enableHistorical =
            config.historicalToolChars !== undefined ||
            config.historicalToolArgChars !== undefined ||
            config.historicalReasoningChars !== undefined;
          // 只折叠同一用户回合内已保留完整新回执的旧副本，比较原文，绝不按截断后的前缀判等。
          const visibleResults = new Map<string, Set<string>>();
          let seenToolGroupsFromNewest = 0;
          for (const rawGroup of allGroupsFromNewest) {
            if (kept.length > 0 && used + rawGroup.length > budget) {
              break;
            }
            const isToolGroup = rawGroup[0]?.role === "assistant" && !!rawGroup[0].toolCalls?.length;
            const toolGroupIndexFromOldest = isToolGroup
              ? totalToolGroups - 1 - seenToolGroupsFromNewest
              : -1;
            const historical = isToolGroup && toolGroupIndexFromOldest < historicalCutoff;
            if (isToolGroup) seenToolGroupsFromNewest += 1;
            if (rawGroup.some(m => m.role === "user")) visibleResults.clear();
            const calls = rawGroup[0]?.toolCalls;
            const group = rawGroup.map((message) => {
              if (message.role === "tool" && message.toolStatus === "completed" && !message.parts?.length &&
                  message.toolOutcome?.status === "succeeded" && message.toolOutcome.stateChanged === false &&
                  message.content.length >= 512 && message.content.length <= config.maxToolOutputChars) {
                const call = calls?.find(c => c.id === message.toolCallId);
                if (call) {
                  const key = normalizeToolCallSignature(call);
                  const seen = visibleResults.get(key) ?? new Set<string>();
                  if (historical && enableHistorical && seen.has(message.content)) {
                    return { ...message, content: "[与后续同参数 " + call.name + " 完整回执逐字相同，省略此历史副本]" };
                  }
                  if (!historical || config.historicalToolChars === undefined || message.content.length <= config.historicalToolChars) {
                    seen.add(message.content);
                    visibleResults.set(key, seen);
                  }
                }
              }
              if (enableHistorical && isToolGroup && historical) {
                if (message.role === "tool" && config.historicalToolChars !== undefined) {
                  return projectHistoricalTool(message, Math.min(config.historicalToolChars, config.maxToolOutputChars));
                }
                if (message.role === "assistant") {
                  return projectHistoricalAssistant(
                    message,
                    config.historicalToolArgChars,
                    config.historicalReasoningChars,
                    ctx.getOptional(ToolRegistryKey)
                  );
                }
              }
              return projectMessage(message, config.maxToolOutputChars, pruneFn);
            });
            const groupChars = group.reduce((sum, m) => sum + estimateMessageChars(m), 0);
            if (kept.length > 0 && usedChars + groupChars > maxTotalChars) {
              break;
            }
            if (latestUser && rawGroup.includes(latestUser)) latestUserKept = true;
            kept.push(group);
            used += group.length;
            usedChars += groupChars;
          }

          const dialog = kept.reverse().flat();
          if (enableHistorical) {
            if (latestUser && !latestUserKept) {
              dialog.unshift({ ...latestUser });
            }
          }
          foldRepeatedReads(dialog);
          const finalDialog =
            !enableHistorical && config.microPruneOldTools !== false
              ? microPruneOldToolOutputs(dialog)
              : dialog;
          return [...systemMsgs, ...finalDialog];
        }
      });
    }
  });
}
