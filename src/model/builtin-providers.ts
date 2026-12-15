/**
 * LinCode - 内置模型提供商目录（与 DeepSeek Harness 对齐的统一 Provider 模型）
 *
 * 所有厂商一律使用同一 `ModelProviderConfig` 结构，不再区分“通用”与“百炼”插件；
 * 内置目录仅作为默认值，用户 `~/.lincode/models.json` 中的字段会覆盖对应内置项。
 */

import type {
  ModelProviderConfig,
  ProviderModelConfig,
  ThinkingLevel,
  ThinkingWireStyle
} from "../contracts/model.ts";
import { resolveModelContextSpecs } from "./model-specs.ts";

/** 按思考透传风格与模型名称推导支持的思考档位 */
export function resolveThinkingLevels(
  provider: Pick<ModelProviderConfig, "thinkingStyle">,
  model?: Pick<ProviderModelConfig, "thinkingLevels"> & { id?: string | undefined } | undefined
): readonly ThinkingLevel[] {
  if (model?.thinkingLevels !== undefined) {
    return [...model.thinkingLevels];
  }
  const byStyle = defaultThinkingLevelsForStyle(provider.thinkingStyle ?? "none");
  if (byStyle.length > 0) {
    return byStyle;
  }
  const bare = (model?.id ?? "").trim().toLowerCase();
  if (/^(deepseek-v4|deepseek-flash|deepseek-reasoner|deepseek-r1|o1|o3|o4|gpt-5)/.test(bare)) {
    return ["disabled", "enabled", "low", "medium", "high", "max"];
  }
  if (/^(glm-4\.[67]|glm-5|qwq|qwen3|spark-x2\.6)/.test(bare)) {
    return ["enabled", "disabled"];
  }
  return [];
}

export function defaultThinkingLevelsForStyle(style: ThinkingWireStyle): readonly ThinkingLevel[] {
  switch (style) {
    case "deepseek-effort":
      return ["disabled", "enabled", "low", "medium", "high", "max"];
    case "toggle":
      return ["enabled", "disabled"];
    case "none":
    default:
      return [];
  }
}

function model(id: string, extra: Omit<ProviderModelConfig, "id" | "contextWindow" | "maxOutputTokens" | "defaultMaxTokens"> = {}): ProviderModelConfig {
  return {
    id,
    ...resolveModelContextSpecs(id),
    ...extra
  };
}

export const BUILTIN_PROVIDERS: readonly ModelProviderConfig[] = [
  {
    id: "deepseek",
    displayName: "DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    thinkingStyle: "deepseek-effort",
    builtin: true,
    models: [
      model("deepseek-flash", { displayName: "DeepSeek-V4.1-Flash", description: "高速对话与工具调用 · 1M 上下文" }),
      model("deepseek-v4-pro", { displayName: "DeepSeek-V4-Pro", description: "旗舰深度推理思考模型 · 1M 上下文" })
    ]
  },
  {
    id: "bailian",
    displayName: "阿里云百炼 (DashScope)",
    api: "openai-completions",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "DASHSCOPE_API_KEY",
    thinkingStyle: "deepseek-effort",
    builtin: true,
    models: [
      model("deepseek-v4-pro", { displayName: "DeepSeek-V4-Pro (百炼托管)", description: "百炼托管 DeepSeek-V4-Pro · 1M 上下文" })
    ]
  },
  {
    id: "xfyun",
    displayName: "讯飞星辰 (XfyunSpark)",
    api: "openai-completions",
    baseUrl: "https://maas-api.cn-huabei-1.xf-yun.com/v2",
    apiKeyEnv: "XFYUN_API_KEY",
    thinkingStyle: "toggle",
    builtin: true,
    models: [
      model("spark-x2.6-4b", { description: "端侧轻量 · 1M 上下文" }),
      model("spark-x2.6", { description: "旗舰 MoE · 1M 上下文" }),
      model("spark-x2.6-1.7b", { description: "超轻量端侧模型 · 1M 上下文" }),
      model("xopdeepseekv4pro", { description: "DeepSeek-V4-Pro 托管 · 1M 上下文" }),
      model("xopqwen36v35b", { description: "Qwen3.6-35B 托管 · 256K 上下文" }),
      model("xopglm5", { description: "GLM-5 托管 · 200K 上下文" })
    ]
  },
  {
    id: "glm",
    displayName: "智谱 GLM",
    api: "openai-completions",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    apiKeyEnv: "ZHIPU_API_KEY",
    fallbackApiKeyEnvs: ["GLM_API_KEY"],
    thinkingStyle: "toggle",
    builtin: true,
    models: [
      model("glm-5.4", { description: "新一代旗舰 · 1M 上下文" }),
      model("glm-5.3-flash", { description: "原生多模态极速版 · 1M 上下文" }),
      model("glm-4.7", { description: "智能体编程主力模型 · 200K 上下文" }),
      model("glm-4.7-flash", { description: "轻量高性价比 Flash · 128K 上下文" }),
      model("glm-4.6", { description: "200K 上下文编程模型" })
    ]
  },
  {
    id: "anthropic",
    displayName: "Anthropic",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    thinkingStyle: "none",
    builtin: true,
    models: [
      model("claude-sonnet-5-5", { description: "旗舰平衡 · 1M 上下文" }),
      model("claude-opus-5-5", { description: "深度推理与复杂 Agent · 1M 上下文" }),
      model("claude-haiku-5-5", { description: "极速轻量高性价比 · 1M 上下文" }),
      model("claude-sonnet-4-6", { description: "Sonnet 4.6 稳定版 · 1M 上下文" })
    ]
  },
  {
    id: "openai",
    displayName: "OpenAI",
    api: "openai-completions",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    thinkingStyle: "none",
    builtin: true,
    models: [
      model("gpt-4.1", { description: "通用高质量模型 · 1M 上下文" }),
      model("gpt-5", { description: "新一代推理模型 · 256K 上下文" })
    ]
  }
];

export function getBuiltinProvider(id: string): ModelProviderConfig | undefined {
  const found = BUILTIN_PROVIDERS.find((provider) => provider.id === id);
  return found ? cloneProvider(found) : undefined;
}

/** 深拷贝内置目录，避免运行时修改污染模块级默认值 */
export function cloneBuiltinProviders(): ModelProviderConfig[] {
  return BUILTIN_PROVIDERS.map(cloneProvider);
}

export function cloneProvider(provider: ModelProviderConfig): ModelProviderConfig {
  return {
    ...provider,
    ...(provider.fallbackApiKeyEnvs ? { fallbackApiKeyEnvs: [...provider.fallbackApiKeyEnvs] } : {}),
    ...(provider.extraHeaders ? { extraHeaders: { ...provider.extraHeaders } } : {}),
    models: provider.models.map((item) => ({
      ...item,
      ...(item.thinkingLevels ? { thinkingLevels: [...item.thinkingLevels] } : {})
    }))
  };
}