/**
 * LinCode - Alibaba Cloud Model Studio (Bailian) OpenAI-compatible provider.
 */

import type { ThinkingLevel } from "../contracts/model.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

export const BAILIAN_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1";
export const BAILIAN_API_KEY_ENV = "DASHSCOPE_API_KEY";
export const BAILIAN_DEFAULT_MODEL = "deepseek-v4-pro";

export interface BailianOptions {
  apiKey: string;
  apiKeyEnvName?: string | undefined;
  baseUrl?: string | undefined;
  model?: string | undefined;
  thinking?: ThinkingLevel | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export class BailianProvider extends OpenAICompatibleProvider {
  constructor(options: BailianOptions) {
    const thinking = options.thinking;
    const extraBody: Record<string, unknown> = {};
    if (thinking === "enabled" || thinking === "disabled") {
      extraBody["thinking"] = { type: thinking };
    } else if (thinking === "low" || thinking === "medium" || thinking === "high" || thinking === "max") {
      extraBody["reasoning_effort"] = thinking;
    }
    if (
      typeof options.temperature === "number" &&
      Number.isFinite(options.temperature) &&
      thinking !== "enabled" &&
      thinking !== "low" &&
      thinking !== "medium" &&
      thinking !== "high" &&
      thinking !== "max"
    ) {
      extraBody["temperature"] = options.temperature;
    }

    super({
      providerLabel: "Bailian",
      apiKeyEnvName: options.apiKeyEnvName ?? BAILIAN_API_KEY_ENV,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl ?? BAILIAN_BASE_URL,
      model: options.model ?? BAILIAN_DEFAULT_MODEL,
      timeoutMs: options.timeoutMs,
      defaultMaxTokens: options.defaultMaxTokens,
      maxCalls: options.maxCalls,
      ...(Object.keys(extraBody).length > 0 ? { extraBody } : {}),
      thinkingLevel: thinking,
      fetchImpl: options.fetchImpl
    });
  }
}
