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

export type AssistantMessagePhase = "commentary" | "final_answer";

export interface ChatMessage {
  /** 随父工具回执保存的子任务计量，不含任务正文、回复或推理。 */
  subagentUsage?: readonly SubagentUsage[] | undefined;
  role: ChatRole;
  /** 助手消息语义阶段：commentary 为过程播报，final_answer 为终态交付。 */
  phase?: AssistantMessagePhase | undefined;
  /** 瞬态动态系统提示（不持久化）；协议适配器将其追加到尾部而非静态系统前缀，以保护 KV Prompt Cache。 */
  ephemeral?: boolean | undefined;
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
  toolExecuted?: boolean | undefined;
  toolStatus?: "completed" | "error" | "cancelled" | undefined;
  toolOutcome?: ToolOutcome | undefined;
  toolOutputReference?: string | undefined;
  /** 消息或工具执行的起止时间戳，单位为毫秒。 */
  time?: { readonly start: number; readonly end: number } | undefined;
}

export type SubagentUsage = Pick<import("./services/agent-ext.ts").SubagentRunRecord,
  "runId" | "parentRunId" | "role" | "backend" | "status" | "startedAt" | "finishedAt" |
  "steps" | "toolCallsExecuted" | "usage" | "tokensPartial" | "progressTokens" | "needsRevision">;

export interface ModelToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** 已缓存的输入 Token 数，未报告时保持未知。 */
  cachedPromptTokens?: number | undefined;
  /** 本次请求新写入缓存的输入 Token 数（如 Anthropic cache_creation_input_tokens）。 */
  cacheCreationTokens?: number | undefined;
}

export interface ModelRequest {
  /** 会话级缓存键（如 sessionId），供支持 prompt_cache_key 的协议透传。 */
  cacheKey?: string | undefined;
  /** 是否启用协议级 Prompt Cache（默认 true）。 */
  enablePromptCache?: boolean | undefined;
  /** 当前工具列表是完整授权范围，适配器不得隐式追加供应商工具。 */
  restrictTools?: boolean | undefined;
  messages: readonly ChatMessage[];
  tools?: readonly ModelToolSpec[] | undefined;
  maxTokens?: number | undefined;
  reasoningEffort?: "low" | "high" | "max" | undefined;
  signal?: AbortSignal | undefined;
}

export interface ModelResponse {
  content: string;
  phase?: AssistantMessagePhase | undefined;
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

/** 模型提供商底层协议类型 */
export type ModelApiProtocol =
  | "openai-completions"
  | "anthropic-messages"
  | "google-generative-ai";

/** 思考参数在不同厂商 Chat Completions 请求中的透传风格 */
export type ThinkingWireStyle =
  | "none"
  | "toggle"
  | "deepseek-effort";

/** 单个提供商下已启用的模型配置 */
export interface ProviderModelConfig {
  id: string;
  displayName?: string | undefined;
  description?: string | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  defaultMaxTokens?: number | undefined;
  thinking?: "enabled" | "disabled" | undefined;
  thinkingLevels?: readonly ThinkingLevel[] | undefined;
}

/** 统一模型提供商配置（所有内置与自定义厂商一律使用同一结构） */
export interface ModelProviderConfig {
  /** 唯一提供商 ID（小写字母开头，[a-z][a-z0-9-]*） */
  id: string;
  /** 界面展示名称 */
  displayName: string;
  /** 底层协议类型 */
  api: ModelApiProtocol;
  /** API Base URL */
  baseUrl: string;
  /** 优先使用的环境变量名（同时作为 credentials.json 中的凭证键） */
  apiKeyEnv?: string | undefined;
  /** 可选后备环境变量名列表 */
  fallbackApiKeyEnvs?: readonly string[] | undefined;
  /** 思考参数透传风格，默认 "none" */
  thinkingStyle?: ThinkingWireStyle | undefined;
  /** 是否内置提供商 */
  builtin?: boolean | undefined;
  /** 默认请求参数 */
  timeoutMs?: number | undefined;
  temperature?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  supportsPromptCacheKey?: boolean | undefined;
  extraHeaders?: Readonly<Record<string, string>> | undefined;
  /** 该提供商下已启用的模型列表 */
  models: ProviderModelConfig[];
}

/** 模型探测结果条目 */
export interface DiscoveredModelInfo {
  id: string;
  name: string;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  ownedBy?: string | undefined;
}

/** 查找可用模型请求 */
export interface ModelDiscoveryRequest {
  providerId?: string | undefined;
  baseUrl?: string | undefined;
  api?: ModelApiProtocol | undefined;
  apiKey?: string | undefined;
  headers?: Readonly<Record<string, string>> | undefined;
  signal?: AbortSignal | undefined;
}

/** 当前激活模型选择 */
export interface ActiveModelSelection {
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel | null | undefined;
}

/** 面向 UI 的提供商摘要（绝不包含明文密钥） */
export interface ProviderSummary extends Omit<ModelProviderConfig, "id" | "models"> {
  id: string;
  models: readonly ProviderModelConfig[];
  hasApiKey: boolean;
  maskedApiKey?: string | undefined;
  apiKeySource?: "stored" | "env" | "missing" | undefined;
  active: boolean;
  activeModelId?: string | undefined;
}
