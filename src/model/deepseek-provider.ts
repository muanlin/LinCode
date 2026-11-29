/**
 * LinCode - DeepSeek HTTP 模型适配器（基于 OpenAICompatibleProvider 参数化）
 */

import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export interface DeepSeekOptions {
  apiKey: string;
  baseUrl?: string | undefined;
  model?: string | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class DeepSeekProvider extends OpenAICompatibleProvider {
  constructor(options: DeepSeekOptions) {
    super({
      providerLabel: "DeepSeek",
      apiKeyEnvName: "DEEPSEEK_API_KEY",
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? "https://api.deepseek.com",
      model: options.model ?? "deepseek-chat",
      timeoutMs: options.timeoutMs,
      defaultMaxTokens: options.defaultMaxTokens,
      maxCalls: options.maxCalls,
      fetchImpl: options.fetchImpl
    });
  }
}
