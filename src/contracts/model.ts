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
  usage?: ModelUsage | undefined;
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
  reasoningContent?: string | undefined;
  toolCalls?: ToolCall[] | undefined;
  finishReason: "stop" | "length" | "tool_calls" | "unknown";
  usage?: ModelUsage | undefined;
}

export type ModelStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "done"; response: ModelResponse };

export type ThinkingLevel = "enabled" | "disabled" | "low" | "medium" | "high";

export interface ModelProvider {
  readonly name: string;
  readonly thinkingLevel?: ThinkingLevel | undefined;
  complete(request: ModelRequest): Promise<ModelResponse>;
  completeStream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

/**
 * 已知内置预设厂商标识；同时允许第三方模型插件扩展任意自定义 providerKind 字符串。
 */
export type ModelProviderKind =
  | "xfyun"
  | "deepseek"
  | "glm"
  | "anthropic"
  | "initial"
  | (string & {});

export interface ModelCatalogPreset {
  id: string;
  providerKind: ModelProviderKind;
  providerLabel: string;
  model: string;
  description: string;
  envNames: readonly string[];
  thinking?: "enabled" | "disabled" | undefined;
  thinkingLevels?: readonly ThinkingLevel[] | undefined;
}

export interface ModelCatalogEntry extends ModelCatalogPreset {
  displayName: string;
  configured: boolean;
  active: boolean;
}
