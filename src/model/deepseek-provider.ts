/**
 * LinCode - DeepSeek 官方 HTTP 模型适配器
 *
 * 依据 DeepSeek API 官方文档 (`https://api-docs.deepseek.com/zh-cn/`)：
 * - Base URL: `https://api.deepseek.com`
 * - 默认模型: `deepseek-chat`，推理模型: `deepseek-reasoner`（输出 `reasoning_content` 且不透传采样温度）
 * - 默认鉴权环境变量: `DEEPSEEK_API_KEY`
 */

import { buildReasoningExtraBody } from "./http-transport.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_API_KEY_ENV = "DEEPSEEK_API_KEY";
export const DEEPSEEK_MODELS = ["deepseek-flash", "deepseek-v4-pro"] as const;

export const DEEPSEEK_THINKING_LEVELS = ["disabled", "enabled", "low", "high", "max"] as const;
export type DeepSeekThinkingLevel = (typeof DEEPSEEK_THINKING_LEVELS)[number];

export type DeepSeekModelId = (typeof DEEPSEEK_MODELS)[number] | (string & {});

export interface DeepSeekOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: DeepSeekModelId | undefined;
  thinking?: DeepSeekThinkingLevel | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class DeepSeekProvider extends OpenAICompatibleProvider {
  private readonly options: DeepSeekOptions;

  constructor(options: DeepSeekOptions) {
    const model = options.model ?? "deepseek-flash";
    const thinking = options.thinking;
    const canSetTemperature = thinking === "disabled" ||
      (thinking === undefined && model !== "deepseek-reasoner" && model !== "deepseek-v4-pro");
    const extraBody = {
      ...buildReasoningExtraBody({
        thinking: thinking === undefined || thinking === "disabled" ? thinking : "enabled",
        temperature: canSetTemperature ? options.temperature : undefined
      }),
      ...(thinking === "low" || thinking === "high" || thinking === "max"
        ? { reasoning_effort: thinking }
        : {})
    };

    super({
      providerLabel: "DeepSeek",
      apiKeyEnvName: options.apiKeyEnvName ?? DEEPSEEK_API_KEY_ENV,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? DEEPSEEK_BASE_URL,
      model,
      timeoutMs: options.timeoutMs,
      defaultMaxTokens: options.defaultMaxTokens,
      maxCalls: options.maxCalls,
      extraBody,
      thinkingLevel: thinking,
      fetchImpl: options.fetchImpl
    });
    this.options = { ...options };
  }

  withThinking(thinking: DeepSeekThinkingLevel | undefined, apiKey: string): DeepSeekProvider {
    return new DeepSeekProvider({ ...this.options, thinking, apiKey });
  }
}
