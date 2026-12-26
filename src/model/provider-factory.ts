/**
 * LinCode - 统一协议 Provider 工厂
 *
 * 根据 `ModelProviderConfig`（协议 + 思考参数风格）与模型配置直接构造
 * `OpenAICompatibleProvider` / `AnthropicMessagesProvider`，彻底消除各厂商重复子类。
 */

import type {
  ModelProvider,
  ModelProviderConfig,
  ProviderModelConfig,
  ThinkingLevel,
  ThinkingWireStyle
} from "../contracts/model.ts";
import { resolveThinkingLevels } from "./builtin-providers.ts";
import { AnthropicMessagesProvider } from "./anthropic-provider.ts";
import { OpenAICompatibleProvider } from "./openai-compatible-provider.ts";

/** 默认 `deepseek-effort` 模型允许的推理强度档位 */
const EFFORT_LEVELS = new Set<ThinkingLevel>(["low", "medium", "high", "max"]);

function buildThinkingExtraBody(
  provider: ModelProviderConfig,
  model: ProviderModelConfig,
  thinkingLevel: ThinkingLevel | undefined
): Record<string, unknown> | undefined {
  const style: ThinkingWireStyle = provider.thinkingStyle ?? "none";
  const extra: Record<string, unknown> = {};
  const effective = thinkingLevel ?? model.thinking;

  if (style === "toggle") {
    if (effective === "enabled" || effective === "disabled") {
      extra["thinking"] = { type: effective };
    }
  } else if (style === "deepseek-effort") {
    if (effective === "enabled" || effective === "disabled") {
      extra["thinking"] = { type: effective };
    } else if (effective && EFFORT_LEVELS.has(effective)) {
      extra["thinking"] = { type: "enabled" };
      extra["reasoning_effort"] = effective;
    }
  }

  // 开启思考/推理强度时不少厂商禁止设置温度，仅在未启用思考时透传 temperature
  const thinkingActive =
    effective === "enabled" ||
    (style === "deepseek-effort" && effective !== undefined && effective !== "disabled");
  if (provider.temperature !== undefined && Number.isFinite(provider.temperature) && !thinkingActive) {
    extra["temperature"] = provider.temperature;
  }

  return Object.keys(extra).length > 0 ? extra : undefined;
}

/**
 * 根据提供商与模型配置构造底层协议适配器。
 * 无 API Key 时底层构造函数会抛出带环境变量名的清晰错误。
 */
export function createProtocolProvider(
  provider: ModelProviderConfig,
  model: ProviderModelConfig,
  apiKey: string,
  thinkingLevel?: ThinkingLevel,
  fetchImpl?: typeof fetch
): ModelProvider {
  const apiKeyEnvName = provider.apiKeyEnv ?? "API_KEY";
  const apiKeyValue = apiKey.trim();
  const extraHeaders = provider.extraHeaders ? { ...provider.extraHeaders } : undefined;

  if (provider.api === "anthropic-messages") {
    return new AnthropicMessagesProvider({
      providerLabel: provider.displayName,
      apiKey: apiKeyValue,
      apiKeyEnvName,
      baseUrl: provider.baseUrl,
      model: model.id,
      timeoutMs: provider.timeoutMs,
      defaultMaxTokens: model.defaultMaxTokens ?? provider.defaultMaxTokens,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      maxCalls: provider.maxCalls,
      extraHeaders,
      fetchImpl
    });
  }

  if (provider.api === "google-generative-ai") {
    // 当前运行时尚未内置 Gemini 原生协议传输层；显式报错避免静默发送错误请求
    throw new Error(`提供商 '${provider.id}' 使用 google-generative-ai 协议，当前版本仅支持探测/配置，暂不支持对话请求`);
  }

  const extraBody = buildThinkingExtraBody(provider, model, thinkingLevel);
  return new OpenAICompatibleProvider({
    providerLabel: provider.displayName,
    apiKey: apiKeyValue,
    apiKeyEnvName,
    baseUrl: provider.baseUrl,
    model: model.id,
    timeoutMs: provider.timeoutMs,
    defaultMaxTokens: model.defaultMaxTokens ?? provider.defaultMaxTokens,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    maxCalls: provider.maxCalls,
    ...(provider.supportsPromptCacheKey !== undefined
      ? { supportsPromptCacheKey: provider.supportsPromptCacheKey }
      : {}),
    extraHeaders,
    ...(extraBody ? { extraBody } : {}),
    requestEfforts: provider.thinkingStyle === "deepseek-effort" && (thinkingLevel ?? model.thinking) !== "disabled"
      ? resolveThinkingLevels(provider, model) : [],
    thinkingLevel,
    fetchImpl
  });
}