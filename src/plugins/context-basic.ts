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
  SessionServiceKey
} from "../contracts/services.ts";
import type { ChatMessage } from "../contracts/model.ts";
import { formatCompactionSummaryMessage, groupAtomicMessages } from "../context/compaction.ts";

export interface BasicContextConfig {
  maxMessages: number;
  maxToolOutputChars: number;
  maxTotalChars: number;
}

const DEFAULT_MAX_MESSAGES = 24;
const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 4_000;
const DEFAULT_MAX_TOTAL_CHARS = 64_000;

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

export function createBasicContextPlugin(): PluginDefinition<BasicContextConfig> {
  return {
    id: "context-basic",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CompactionServiceKey, SessionServiceKey],
    provides: [ContextBuilderKey],

    validateConfig(raw: unknown): BasicContextConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxMessages =
        typeof r["maxMessages"] === "number" && r["maxMessages"] > 0
          ? r["maxMessages"]
          : DEFAULT_MAX_MESSAGES;
      const maxToolOutputChars =
        typeof r["maxToolOutputChars"] === "number" && r["maxToolOutputChars"] > 0
          ? r["maxToolOutputChars"]
          : DEFAULT_MAX_TOOL_OUTPUT_CHARS;
      const maxTotalChars =
        typeof r["maxTotalChars"] === "number" && r["maxTotalChars"] > 0
          ? r["maxTotalChars"]
          : DEFAULT_MAX_TOTAL_CHARS;
      return { maxMessages, maxToolOutputChars, maxTotalChars };
    },

    activate(ctx, config) {
      const compaction = ctx.getOptional(CompactionServiceKey);
      const session = ctx.getOptional(SessionServiceKey);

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
          const dialogMsgs = activeDialogRaw.map((m) =>
            projectMessage(m, config.maxToolOutputChars, pruneFn)
          );

          const budget = Math.max(1, config.maxMessages - systemMsgs.length);
          const systemChars = systemMsgs.reduce((sum, m) => sum + estimateMessageChars(m), 0);
          const groups = groupAtomicMessages(dialogMsgs);
          const kept: ChatMessage[][] = [];
          let used = 0;
          let usedChars = systemChars;

          for (let i = groups.length - 1; i >= 0; i -= 1) {
            const group = groups[i]!;
            const groupChars = group.reduce((sum, m) => sum + estimateMessageChars(m), 0);
            if (
              kept.length > 0 &&
              (used + group.length > budget || usedChars + groupChars > config.maxTotalChars)
            ) {
              break;
            }
            kept.unshift(group);
            used += group.length;
            usedChars += groupChars;
          }

          return [...systemMsgs, ...kept.flat()];
        }
      });
    }
  };
}
