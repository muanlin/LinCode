/**
 * LinCode - 模型提供者契约 (ModelProvider)
 *
 * 业务层（CLI / Agent 循环）只依赖本接口，不直接导入任何具体厂商实现。
 */

import type { JsonSchemaObject, ToolCall } from "./tool.ts";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  toolCalls?: ToolCall[] | undefined;
  toolCallId?: string | undefined;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ModelRequest {
  messages: readonly ChatMessage[];
  tools?: readonly ModelToolSpec[] | undefined;
  maxTokens?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface ModelResponse {
  content: string;
  toolCalls?: ToolCall[] | undefined;
  finishReason: "stop" | "length" | "tool_calls" | "unknown";
  usage?: ModelUsage | undefined;
}

export type ModelStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "done"; response: ModelResponse };

export interface ModelProvider {
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
  completeStream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}
