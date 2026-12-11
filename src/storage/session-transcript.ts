import { createHash } from "node:crypto";
import type { ChatMessage } from "../contracts/model.ts";
import type { SessionTimelineEvent } from "../contracts/services/core.ts";

function formatModel(modelId?: string) {
  const separator = modelId?.indexOf(":") ?? -1;
  return {
    id: (separator >= 0 ? modelId?.slice(separator + 1) : modelId) || "unknown",
    providerID: (separator >= 0 ? modelId?.slice(0, separator) : undefined) || "unknown",
    variant: "default"
  };
}

function formatTokens(usage?: ChatMessage["usage"]) {
  return {
    input: usage?.promptTokens ?? 0,
    output: usage?.completionTokens ?? 0,
    reasoning: 0,
    cache: { read: 0, write: 0 }
  };
}

function parseToolInput(rawArguments: string): Record<string, unknown> {
  try {
    const input: unknown = JSON.parse(rawArguments);
    if (input && typeof input === "object" && !Array.isArray(input)) {
      return { ...input };
    }
  } catch {
    // 原始参数保留下来，便于分析解析失败的调用。
  }
  return { raw: rawArguments };
}

function eventTime(event?: SessionTimelineEvent): number {
  const timestamp = Date.parse(event?.timestamp ?? "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function formatTime(message: ChatMessage, timestamp: number) {
  return {
    created: message.time?.start ?? timestamp,
    completed: message.time?.end ?? timestamp
  };
}

interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  state: {
    status: "completed" | "error" | "pending";
    input: Record<string, unknown>;
    content: Array<{ type: "text"; text: string }>;
    metadata: Record<string, never>;
  };
  time: { created: number; completed?: number };
}

type AssistantPart = ToolPart
  | { type: "reasoning"; text: string; time: ReturnType<typeof formatTime> }
  | { type: "text"; text: string };

export function buildSessionTranscript(
  events: readonly SessionTimelineEvent[],
  opts: { sessionId: string; directory: string; title?: string; agent?: string; parentID?: string }
): { info: Record<string, unknown>; messages: Record<string, unknown>[] } {
  const messages: Record<string, unknown>[] = [];
  const pending = new Map<string, ToolPart>();
  const tokens = formatTokens();
  const agent = opts.agent ?? "build";
  let firstUserText = "";
  let model = formatModel();

  for (const event of events) {
    if (event.type === "turn_end") {
      const lastAssistant = [...messages].reverse().find((message) => message["type"] === "assistant");
      if (lastAssistant) {
        lastAssistant["turnStatus"] = event.status;
        lastAssistant["turnEndReason"] = event.endReason;
        lastAssistant["model"] = formatModel(event.modelId);
        lastAssistant["time"] = { created: event.time.start, completed: event.time.end };
      }
      continue;
    }
    const message = event.message;
    const timestamp = eventTime(event);
    const id = `msg_${opts.sessionId}_${event.seq}`;

    if (message.role === "user") {
      firstUserText ||= message.content.trim().replace(/\s+/g, " ");
      messages.push({ id, time: { created: timestamp }, type: "user", text: message.content });
    } else if (message.role === "assistant") {
      const time = formatTime(message, timestamp);
      const content: AssistantPart[] = [];
      const stepModel = formatModel(message.modelId);
      if (message.modelId) model = stepModel;
      if (message.reasoningContent) {
        content.push({ type: "reasoning", text: message.reasoningContent, time });
      }
      for (const call of message.toolCalls ?? []) {
        const part: ToolPart = {
          type: "tool",
          id: call.id,
          name: call.name,
          state: { status: "pending", input: parseToolInput(call.rawArguments), content: [], metadata: {} },
          time: { created: time.created }
        };
        content.push(part);
        pending.set(call.id, part);
      }
      if (message.content) content.push({ type: "text", text: message.content });
      const stepTokens = formatTokens(message.usage);
      tokens.input += stepTokens.input;
      tokens.output += stepTokens.output;
      messages.push({
        id, time, type: "assistant", agent, model: stepModel, content,
        finish: message.finishReason === "tool_calls" ? "tool-calls" : (message.finishReason ?? "stop"),
        cost: 0,
        tokens: stepTokens
      });
    } else if (message.role === "tool" && message.toolCallId) {
      const part = pending.get(message.toolCallId);
      if (!part) continue;
      pending.delete(message.toolCallId);
      const failed = message.toolStatus === undefined
        ? /^(?:错误[:：]|策略拒绝|\[恢复提示\])/.test(message.content.trimStart())
        : message.toolStatus !== "completed";
      part.state.status = failed ? "error" : "completed";
      part.state.content.push({ type: "text", text: message.content });
      part.time = formatTime(message, timestamp);
    }
  }

  return {
    info: {
      id: opts.sessionId,
      parentID: opts.parentID ?? null,
      projectID: createHash("sha256").update(opts.directory).digest("hex"),
      agent,
      model,
      cost: 0,
      tokens,
      time: { created: eventTime(events[0]), updated: eventTime(events.at(-1)) },
      title: opts.title ?? (firstUserText.slice(0, 48) || opts.sessionId),
      location: { directory: opts.directory }
    },
    messages
  };
}
