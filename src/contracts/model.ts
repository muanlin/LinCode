/**
 * LinCode - 模型提供者契约 (ModelProvider)
 *
 * 业务层（CLI / Agent 循环）只依赖本接口，不直接导入任何具体厂商实现。
 */

import type { JsonSchemaObject, ToolCall, ToolOutcome } from "./tool.ts";

export type ChatRole = "system" | "user" | "assistant" | "tool";

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

/** 多模态图像数据源：支持内联 base64 或远程 URL */
export type ImageSource =
  | { readonly type: "base64"; readonly mediaType: ImageMediaType; readonly data: string }
  | { readonly type: "url"; readonly url: string };

/** 用户/工具消息文件附件数据源：支持纯文本、base64 二进制或工作区相对路径 */
export type FileAttachmentSource =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "base64"; readonly data: string }
  | { readonly type: "path"; readonly path: string };

/** 多模态内容块：文本、图像或通用文件附件（如 PDF、代码、JSON、工程数据） */
export type ContentPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source: ImageSource;
      readonly alt?: string | undefined;
      readonly detail?: "auto" | "low" | "high" | undefined;
    }
  | {
      readonly type: "file";
      readonly filename: string;
      readonly mimeType: string;
      readonly source: FileAttachmentSource;
      readonly sizeBytes?: number | undefined;
    };

export interface ChatMessage {
  role: ChatRole;
  /** 可读文本内容（始终保留用于纯文本降级、TUI 渲染、会话检索与摘要） */
  content: string;
  /** 可选模型推理文本，单独展示并保存在会话历史中；支持该字段的模型可续接工具调用。 */
  reasoningContent?: string | undefined;
  /** 可选多模态内容块（图像与文件附件）；视觉/多模态 Provider 优先序列化该字段 */
  parts?: readonly ContentPart[] | undefined;
  toolCalls?: ToolCall[] | undefined;
  toolCallId?: string | undefined;
  usage?: ModelUsage | undefined;
  /** 助手消息的模型标识和结束原因，供会话分析。 */
  modelId?: string | undefined;
  finishReason?: ModelResponse["finishReason"] | undefined;
  /** 工具结果的工具名和执行状态。 */
  toolName?: string | undefined;
  toolStatus?: "completed" | "error" | "cancelled" | undefined;
  toolOutcome?: ToolOutcome | undefined;
  toolOutputReference?: string | undefined;
  /** 消息或工具执行的起止时间戳，单位为毫秒。 */
  time?: { readonly start: number; readonly end: number } | undefined;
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
  | { type: "reasoning_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "done"; response: ModelResponse };

export type ThinkingLevel = "enabled" | "disabled" | "low" | "medium" | "high" | "max";

export interface ModelProvider {
  readonly name: string;
  readonly thinkingLevel?: ThinkingLevel | undefined;
  /** 模型官方最大上下文窗口（Token 数），供自动压缩与上下文预算动态适配 */
  readonly contextWindow?: number | undefined;
  /** 模型单次最大输出 Token 上限 */
  readonly maxOutputTokens?: number | undefined;
  complete(request: ModelRequest): Promise<ModelResponse>;
  completeStream?(request: ModelRequest): AsyncIterable<ModelStreamEvent>;
}

/**
 * 已知内置预设厂商标识；同时允许第三方模型插件扩展任意自定义 providerKind 字符串。
 */
export type ModelProviderKind =
  | "bailian"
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
  /** 模型官方最大上下文窗口（Token 数） */
  contextWindow?: number | undefined;
  /** 模型官方最大输出 Token 上限 */
  maxOutputTokens?: number | undefined;
  /** 建议单次请求默认 max_tokens（避免 4096 过小截断长文件/工具参数） */
  defaultMaxTokens?: number | undefined;
  thinking?: "enabled" | "disabled" | undefined;
  thinkingLevels?: readonly ThinkingLevel[] | undefined;
}

export interface ModelCatalogEntry extends ModelCatalogPreset {
  displayName: string;
  configured: boolean;
  active: boolean;
}
