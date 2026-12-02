/**
 * LinCode - 模型目录与运行时热切换管理器 (ModelCatalog)
 *
 * 参考 OpenCode `/models` 设计：按提供商分组汇聚内置模型预设与当前启动模型，
 * 支持实时检测环境变量密钥状态并在运行时无重启切换底层 ModelProvider。
 */

import type {
  ModelCatalogEntry,
  ModelCatalogPreset,
  ModelProvider,
  ModelProviderKind,
  ThinkingLevel
} from "../contracts/model.ts";
import { AnthropicMessagesProvider } from "./anthropic-provider.ts";
import { DEEPSEEK_API_KEY_ENV, DeepSeekProvider } from "./deepseek-provider.ts";
import { GLM_ALT_API_KEY_ENV, GLM_API_KEY_ENV, GlmProvider } from "./glm-provider.ts";
import { XFYUN_API_KEY_ENV, XfyunProvider } from "./xfyun-provider.ts";

export type { ModelCatalogEntry, ModelCatalogPreset, ModelProviderKind };

export const BUILTIN_MODEL_PRESETS: readonly ModelCatalogPreset[] = [
  // 讯飞星辰 MaaS
  {
    id: "xfyun/spark-x2.6-4b",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.6-4b",
    description: "星火 X2.6-4B（端侧轻量 · 1M 上下文）",
    envNames: [XFYUN_API_KEY_ENV]
  },
  {
    id: "xfyun/spark-x2.6",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.6",
    description: "星火 X2.6 旗舰 MoE（代码与智能体）",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"]
  },
  {
    id: "xfyun/spark-x2.5",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "spark-x2.5",
    description: "星火 X2.5 通用推理模型",
    envNames: [XFYUN_API_KEY_ENV]
  },
  {
    id: "xfyun/xsparkx2flash",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xsparkx2flash",
    description: "星火 X2-Flash 极速版",
    envNames: [XFYUN_API_KEY_ENV]
  },
  {
    id: "xfyun/xopdeepseekv4pro",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopdeepseekv4pro",
    description: "星辰托管 DeepSeek-V4-Pro",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"]
  },
  {
    id: "xfyun/xopqwen36v35b",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopqwen36v35b",
    description: "星辰托管 Qwen3.6-35B",
    envNames: [XFYUN_API_KEY_ENV]
  },
  {
    id: "xfyun/xopglm5",
    providerKind: "xfyun",
    providerLabel: "XfyunSpark",
    model: "xopglm5",
    description: "星辰托管 GLM-5",
    envNames: [XFYUN_API_KEY_ENV],
    thinkingLevels: ["enabled", "disabled"]
  },

  // DeepSeek 官方
  {
    id: "deepseek/deepseek-chat",
    providerKind: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-chat",
    description: "DeepSeek 通用对话与工具调用",
    envNames: [DEEPSEEK_API_KEY_ENV]
  },
  {
    id: "deepseek/deepseek-reasoner",
    providerKind: "deepseek",
    providerLabel: "DeepSeek",
    model: "deepseek-reasoner",
    description: "DeepSeek 深度推理思考模型",
    envNames: [DEEPSEEK_API_KEY_ENV]
  },

  // 智谱 GLM 官方
  {
    id: "glm/glm-4.5",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.5",
    description: "GLM-4.5 混合推理（开启 Thinking）",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    thinking: "enabled",
    thinkingLevels: ["enabled", "disabled"]
  },
  {
    id: "glm/glm-4.5-air",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.5-air",
    description: "GLM-4.5-Air 轻量高性价比",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV]
  },
  {
    id: "glm/glm-4.5-flash",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.5-flash",
    description: "GLM-4.5-Flash 免费高速",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV]
  },
  {
    id: "glm/glm-4.6",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4.6",
    description: "GLM-4.6 200K 上下文编程旗舰",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV],
    thinking: "enabled",
    thinkingLevels: ["enabled", "disabled"]
  },
  {
    id: "glm/glm-4-plus",
    providerKind: "glm",
    providerLabel: "GLM",
    model: "glm-4-plus",
    description: "GLM-4-Plus 综合增强模型",
    envNames: [GLM_API_KEY_ENV, GLM_ALT_API_KEY_ENV]
  },

  // Anthropic 官方
  {
    id: "anthropic/claude-sonnet-4-20250514",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-sonnet-4-20250514",
    description: "Claude Sonnet 4",
    envNames: ["ANTHROPIC_API_KEY"]
  },
  {
    id: "anthropic/claude-3-7-sonnet-latest",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-3-7-sonnet-latest",
    description: "Claude 3.7 Sonnet",
    envNames: ["ANTHROPIC_API_KEY"]
  },
  {
    id: "anthropic/claude-3-5-haiku-latest",
    providerKind: "anthropic",
    providerLabel: "Anthropic",
    model: "claude-3-5-haiku-latest",
    description: "Claude 3.5 Haiku 轻量快速",
    envNames: ["ANTHROPIC_API_KEY"]
  }
];

function resolveEnvKey(
  envNames: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): { apiKey: string; envName: string } | undefined {
  for (const name of envNames) {
    const val = env[name];
    if (typeof val === "string" && val.trim() !== "") {
      return { apiKey: val.trim(), envName: name };
    }
  }
  return undefined;
}

export class ModelCatalog {
  private readonly initialProvider: ModelProvider;
  private readonly initialPresetId: string | undefined;
  private currentProvider: ModelProvider;
  private currentPresetId: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(
    initialProvider: ModelProvider,
    options?: {
      env?: Readonly<Record<string, string | undefined>> | undefined;
      fetchImpl?: typeof fetch | undefined;
    }
  ) {
    this.initialProvider = initialProvider;
    this.currentProvider = initialProvider;
    this.env = options?.env ?? process.env;
    this.fetchImpl = options?.fetchImpl;

    const matched = BUILTIN_MODEL_PRESETS.find(
      (p) => `${p.providerLabel}:${p.model}` === initialProvider.name
    );
    this.initialPresetId = matched?.id;
    this.currentPresetId = matched?.id ?? "initial";
  }

  getCurrentProvider(): ModelProvider {
    return this.currentProvider;
  }

  getCurrentId(): string {
    return this.currentPresetId;
  }

  listEntries(): ModelCatalogEntry[] {
    const entries: ModelCatalogEntry[] = [];

    if (!this.initialPresetId) {
      entries.push({
        id: "initial",
        providerKind: "initial",
        providerLabel: "启动配置",
        model: this.initialProvider.name,
        displayName: this.initialProvider.name,
        description: "当前启动配置文件装配的初始模型",
        envNames: [],
        configured: true,
        active: this.currentPresetId === "initial"
      });
    }

    for (const preset of BUILTIN_MODEL_PRESETS) {
      const hasKey =
        preset.id === this.initialPresetId || resolveEnvKey(preset.envNames, this.env) !== undefined;
      entries.push({
        ...preset,
        displayName: `${preset.providerLabel}:${preset.model}`,
        configured: hasKey,
        active: this.currentPresetId === preset.id
      });
    }

    return entries;
  }

  getSupportedThinkingLevels(presetId?: string): readonly ThinkingLevel[] {
    const id = presetId ?? this.currentPresetId;
    const matched = BUILTIN_MODEL_PRESETS.find((p) => p.id === id);
    return matched?.thinkingLevels ?? [];
  }

  setThinkingLevel(level?: ThinkingLevel): { provider: ModelProvider; entry: ModelCatalogEntry } {
    const supported = this.getSupportedThinkingLevels();
    if (supported.length === 0) {
      throw new Error(`当前模型 '${this.currentProvider.name}' 不支持调整思考强度`);
    }
    return this.switchModel(this.currentPresetId, level ?? null, true);
  }

  switchModel(
    target: string,
    thinkingLevel?: ThinkingLevel | null,
    forceRebuild = false
  ): { provider: ModelProvider; entry: ModelCatalogEntry } {
    const query = target.trim();
    if (query === "") {
      throw new Error("请指定目标模型 ID（如 deepseek/deepseek-chat 或 glm/glm-4.5）");
    }

    if (!forceRebuild && thinkingLevel === undefined && (query === "initial" || query === this.initialPresetId)) {
      if (query === "initial" && this.initialPresetId === undefined) {
        this.currentProvider = this.initialProvider;
        this.currentPresetId = "initial";
        const entry = this.listEntries().find((e) => e.id === "initial")!;
        return { provider: this.currentProvider, entry };
      }
      if (query === this.initialPresetId) {
        this.currentProvider = this.initialProvider;
        this.currentPresetId = this.initialPresetId;
        const entry = this.listEntries().find((e) => e.id === this.initialPresetId)!;
        return { provider: this.currentProvider, entry };
      }
    }

    const lower = query.toLowerCase();
    const matched =
      BUILTIN_MODEL_PRESETS.find((p) => p.id.toLowerCase() === lower) ??
      BUILTIN_MODEL_PRESETS.find((p) => p.model.toLowerCase() === lower) ??
      BUILTIN_MODEL_PRESETS.find((p) => `${p.providerLabel}:${p.model}`.toLowerCase() === lower);

    if (!matched) {
      throw new Error(`未找到模型 '${query}'，输入 /models 查看全部可用提供商与模型`);
    }

    if (!forceRebuild && thinkingLevel === undefined && matched.id === this.initialPresetId) {
      this.currentProvider = this.initialProvider;
      this.currentPresetId = matched.id;
      const entry = this.listEntries().find((e) => e.id === matched.id)!;
      return { provider: this.currentProvider, entry };
    }

    const resolvedKey = resolveEnvKey(matched.envNames, this.env);
    if (!resolvedKey) {
      throw new Error(
        `切换 '${matched.id}' 失败：未检测到环境变量 ${matched.envNames.join(" 或 ")}，请先设置后再试`
      );
    }

    const effectiveThinking: "enabled" | "disabled" | undefined =
      thinkingLevel === null
        ? undefined
        : thinkingLevel === "enabled" || thinkingLevel === "disabled"
          ? thinkingLevel
          : matched.thinking;

    let nextProvider: ModelProvider;
    switch (matched.providerKind) {
      case "deepseek":
        nextProvider = new DeepSeekProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          fetchImpl: this.fetchImpl
        });
        break;
      case "glm":
        nextProvider = new GlmProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          thinking: effectiveThinking,
          fetchImpl: this.fetchImpl
        });
        break;
      case "xfyun":
        nextProvider = new XfyunProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          thinking: effectiveThinking,
          fetchImpl: this.fetchImpl
        });
        break;
      case "anthropic":
        nextProvider = new AnthropicMessagesProvider({
          apiKey: resolvedKey.apiKey,
          apiKeyEnvName: resolvedKey.envName,
          model: matched.model,
          fetchImpl: this.fetchImpl
        });
        break;
      default:
        nextProvider = this.initialProvider;
        break;
    }

    this.currentProvider = nextProvider;
    this.currentPresetId = matched.id;
    const entry = this.listEntries().find((e) => e.id === matched.id)!;
    return { provider: nextProvider, entry };
  }
}
