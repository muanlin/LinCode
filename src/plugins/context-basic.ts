/**
 * LinCode - P6-4 基础上下文预算与投影插件 (context-basic)
 *
 * 职责：
 * 1. 不修改 SessionService 中保存的原始完整历史，仅生成发往模型的裁剪视图；
 * 2. 始终保留系统消息 (system)；
 * 3. 截断过长的历史工具输出；
 * 4. 裁剪旧消息时，以“完整交互组”为单位（不切断 assistant toolCalls 与对应的 tool 结果）。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CompactionServiceKey,
  ContextBuilderKey,
  ModelProviderKey,
  SessionServiceKey
} from "../contracts/services.ts";
import type { ChatMessage, ModelProvider } from "../contracts/model.ts";
import { computeDynamicContextBudget, resolveModelContextSpecs } from "../model/model-specs.ts";
import { formatCompactionSummaryMessage } from "../context/compaction.ts";

export interface BasicContextConfig {
  /** 显式固定最大消息数（省略时随当前模型上下文窗口动态放大，避免长任务提前失忆） */
  maxMessages?: number | undefined;
  maxToolOutputChars: number;
  /** 显式固定最大字符数（省略时随模型上下文窗口动态计算） */
  maxTotalChars?: number | undefined;
}

const DEFAULT_MAX_MESSAGES = 120;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 12_000;
const DEFAULT_MAX_TOTAL_CHARS = 240_000;

function estimateMessageChars(msg: ChatMessage): number {
  let chars = msg.content.length;
  if (msg.toolCalls) {
    for (const tc of msg.toolCalls) {
      chars += tc.name.length + tc.rawArguments.length;
    }
  }
  return chars;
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
        content: pruneFn(msg.content, maxToolOutputChars)
      };
    }
    return {
      ...msg,
      content: `${msg.content.slice(0, maxToolOutputChars)}\n... [历史工具输出已截断，原文共 ${msg.content.length} 字符]`
    };
  }
  return { ...msg };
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
  return {
    id: "context-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CompactionServiceKey, SessionServiceKey, ModelProviderKey],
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
      return { maxMessages, maxToolOutputChars, maxTotalChars };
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

          for (const rawGroup of groupsFromNewest(activeDialogRaw)) {
            if (kept.length > 0 && used + rawGroup.length > budget) {
              break;
            }
            const group = rawGroup.map((message) => projectMessage(message, config.maxToolOutputChars, pruneFn));
            const groupChars = group.reduce((sum, m) => sum + estimateMessageChars(m), 0);
            if (kept.length > 0 && usedChars + groupChars > maxTotalChars) {
              break;
            }
            kept.push(group);
            used += group.length;
            usedChars += groupChars;
          }

          return [...systemMsgs, ...kept.reverse().flat()];
        }
      });
    }
  };
}
