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

export type DeepSeekModelId = (typeof DEEPSEEK_MODELS)[number] | (string & {});

export interface DeepSeekOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: DeepSeekModelId | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(options: DeepSeekOptions) {
    const model = options.model ?? "deepseek-flash";
    // DeepSeek 推理模型不透传 temperature，仅非推理模型附带温度参数
    const extraBody =
      model === "deepseek-reasoner" || model === "deepseek-v4-pro"
        ? undefined
        : buildReasoningExtraBody({ temperature: options.temperature });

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
      fetchImpl: options.fetchImpl
    });
  }
}
