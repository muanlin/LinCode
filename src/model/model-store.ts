/**
 * LinCode - 统一模型配置存储（~/.lincode/models.json）
 *
 * - 与内置提供商目录按 providerId 字段级合并；
 * - 原子写入（临时文件 + renameSync），损坏文件安全降级并告警；
 * - `LINCODE_MODELS_CONFIG_PATH` 可覆盖路径；测试环境（NODE_TEST_CONTEXT）
 *   默认使用内存态，不污染宿主机。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ActiveModelSelection,
  ModelApiProtocol,
  ModelProviderConfig,
  ProviderModelConfig,
  ThinkingLevel,
  ThinkingWireStyle
} from "../contracts/model.ts";
import { cloneBuiltinProviders, cloneProvider, resolveThinkingLevels } from "./builtin-providers.ts";
import { deleteUserCredential, saveUserCredential, type CredentialStoreOptions } from "./user-credentials.ts";
import {
  loadClientPrefs,
  resolveClientPrefsPath,
  saveClientPrefsPatch,
  type ClientScope
} from "../config/client-prefs.ts";

const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const THINKING_LEVELS = new Set<ThinkingLevel>(["enabled", "disabled", "low", "medium", "high", "max"]);
const API_PROTOCOLS = new Set<ModelApiProtocol>([
  "openai-completions",
  "anthropic-messages",
  "google-generative-ai"
]);
const THINKING_STYLES = new Set<ThinkingWireStyle>(["none", "toggle", "deepseek-effort"]);

export interface ModelStoreOptions {
  /** 显式指定 models.json 路径；false 表示仅内存态 */
  path?: string | false | undefined;
  /** 显式指定客户端偏好文件路径（隔离 CLI / Desktop 各自选中的默认模型）；false 表示回退写入 models.json */
  clientPrefsPath?: string | false | undefined;
  clientScope?: ClientScope | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  warn?: ((message: string) => void) | undefined;
  /** 凭证存储选项（默认使用与全局一致的用户凭证文件/内存态） */
  credentials?: CredentialStoreOptions | undefined;
}

interface StoredModelsFile {
  version: 1;
  active?: ActiveModelSelection | undefined;
  providers?: Record<string, unknown> | undefined;
}

/** 解析 models.json 路径；测试环境默认内存态 */
export function resolveModelsConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const override = env["LINCODE_MODELS_CONFIG_PATH"]?.trim();
  if (override) {
    return override;
  }
  if (env["NODE_TEST_CONTEXT"] !== undefined) {
    return undefined;
  }
  const homeBase = env["LINCODE_HOME_DIR"]?.trim() || join(homedir(), ".lincode");
  return join(homeBase, "models.json");
}

export function isValidProviderId(id: string): boolean {
  return PROVIDER_ID_PATTERN.test(id);
}

/** 自定义提供商的默认凭证环境变量名 */
export function defaultApiKeyEnvName(providerId: string): string {
  return `LINCODE_PROVIDER_${providerId.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_KEY`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${field} 必须是字符串`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function optionalPositiveInt(value: unknown, field: string, min = 1): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new Error(`${field} 必须是不小于 ${min} 的数字`);
  }
  return Math.floor(value);
}

function parseModelConfig(raw: unknown, field: string): ProviderModelConfig {
  if (!isRecord(raw)) {
    throw new Error(`${field} 必须是对象`);
  }
  const id = optionalString(raw["id"], `${field}.id`);
  if (!id) {
    throw new Error(`${field}.id 必须是非空字符串`);
  }
  let thinking: "enabled" | "disabled" | undefined;
  if (raw["thinking"] !== undefined && raw["thinking"] !== null) {
    if (raw["thinking"] !== "enabled" && raw["thinking"] !== "disabled") {
      throw new Error(`${field}.thinking 仅支持 enabled | disabled`);
    }
    thinking = raw["thinking"];
  }
  let thinkingLevels: ThinkingLevel[] | undefined;
  if (raw["thinkingLevels"] !== undefined && raw["thinkingLevels"] !== null) {
    if (!Array.isArray(raw["thinkingLevels"])) {
      throw new Error(`${field}.thinkingLevels 必须是数组`);
    }
    thinkingLevels = [];
    for (const level of raw["thinkingLevels"]) {
      if (typeof level !== "string" || !THINKING_LEVELS.has(level as ThinkingLevel)) {
        throw new Error(`${field}.thinkingLevels 含非法档位 '${String(level)}'`);
      }
      thinkingLevels.push(level as ThinkingLevel);
    }
  }
  return {
    id,
    ...(optionalString(raw["displayName"], `${field}.displayName`) !== undefined
      ? { displayName: optionalString(raw["displayName"], `${field}.displayName`) }
      : {}),
    ...(optionalString(raw["description"], `${field}.description`) !== undefined
      ? { description: optionalString(raw["description"], `${field}.description`) }
      : {}),
    ...(optionalPositiveInt(raw["contextWindow"], `${field}.contextWindow`, 1024) !== undefined
      ? { contextWindow: optionalPositiveInt(raw["contextWindow"], `${field}.contextWindow`, 1024) }
      : {}),
    ...(optionalPositiveInt(raw["maxOutputTokens"], `${field}.maxOutputTokens`, 256) !== undefined
      ? { maxOutputTokens: optionalPositiveInt(raw["maxOutputTokens"], `${field}.maxOutputTokens`, 256) }
      : {}),
    ...(optionalPositiveInt(raw["defaultMaxTokens"], `${field}.defaultMaxTokens`, 256) !== undefined
      ? { defaultMaxTokens: optionalPositiveInt(raw["defaultMaxTokens"], `${field}.defaultMaxTokens`, 256) }
      : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {})
  };
}

/** 运行时校验并规范化任意输入为统一提供商配置（用于 API/文件/服务边界） */
export function normalizeModelProviderConfig(raw: unknown, idHint?: string): ModelProviderConfig {
  if (!isRecord(raw)) {
    throw new Error("提供商配置必须是对象");
  }
  const rawId = optionalString(raw["id"], "id") ?? idHint;
  const id = rawId?.trim();
  if (!id || !isValidProviderId(id)) {
    throw new Error("提供商 id 必须是以小写字母开头、仅含小写字母/数字/连字符的非空字符串");
  }
  const displayName = optionalString(raw["displayName"], "displayName") ?? id;
  const api = raw["api"];
  if (typeof api !== "string" || !API_PROTOCOLS.has(api as ModelApiProtocol)) {
    throw new Error("提供商 api 仅支持 openai-completions | anthropic-messages | google-generative-ai");
  }
  const baseUrl = optionalString(raw["baseUrl"], "baseUrl");
  if (!baseUrl) {
    throw new Error("提供商 baseUrl 必须是非空 URL");
  }
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("protocol");
    }
  } catch {
    throw new Error(`提供商 baseUrl 必须是合法的 http:// 或 https:// 地址: '${baseUrl}'`);
  }

  const apiKeyEnvRaw = optionalString(raw["apiKeyEnv"], "apiKeyEnv");
  if (apiKeyEnvRaw !== undefined && !ENV_NAME_PATTERN.test(apiKeyEnvRaw)) {
    throw new Error(`apiKeyEnv '${apiKeyEnvRaw}' 必须是合法环境变量名`);
  }
  const apiKeyEnv = apiKeyEnvRaw ?? defaultApiKeyEnvName(id);

  let fallbackApiKeyEnvs: string[] | undefined;
  if (raw["fallbackApiKeyEnvs"] !== undefined && raw["fallbackApiKeyEnvs"] !== null) {
    if (!Array.isArray(raw["fallbackApiKeyEnvs"])) {
      throw new Error("fallbackApiKeyEnvs 必须是字符串数组");
    }
    fallbackApiKeyEnvs = [];
    for (const name of raw["fallbackApiKeyEnvs"]) {
      if (typeof name !== "string" || !ENV_NAME_PATTERN.test(name)) {
        throw new Error(`非法后备环境变量名 '${String(name)}'`);
      }
      fallbackApiKeyEnvs.push(name);
    }
  }

  let thinkingStyle: ThinkingWireStyle | undefined;
  if (raw["thinkingStyle"] !== undefined && raw["thinkingStyle"] !== null) {
    if (typeof raw["thinkingStyle"] !== "string" || !THINKING_STYLES.has(raw["thinkingStyle"] as ThinkingWireStyle)) {
      throw new Error("thinkingStyle 仅支持 none | toggle | deepseek-effort");
    }
    thinkingStyle = raw["thinkingStyle"] as ThinkingWireStyle;
  }

  let extraHeaders: Record<string, string> | undefined;
  if (raw["extraHeaders"] !== undefined && raw["extraHeaders"] !== null) {
    if (!isRecord(raw["extraHeaders"])) {
      throw new Error("extraHeaders 必须是字符串键值对象");
    }
    extraHeaders = {};
    for (const [key, value] of Object.entries(raw["extraHeaders"])) {
      if (typeof value !== "string") {
        throw new Error(`extraHeaders['${key}'] 必须是字符串`);
      }
      extraHeaders[key] = value;
    }
  }

  let models: ProviderModelConfig[] = [];
  if (raw["models"] !== undefined && raw["models"] !== null) {
    if (!Array.isArray(raw["models"])) {
      throw new Error("models 必须是数组");
    }
    models = raw["models"].map((item, index) => parseModelConfig(item, `models[${index}]`));
  }

  const temperature = raw["temperature"];
  if (
    temperature !== undefined &&
    temperature !== null &&
    (typeof temperature !== "number" || !Number.isFinite(temperature))
  ) {
    throw new Error("temperature 必须是数字");
  }

  const supportsPromptCacheKey = raw["supportsPromptCacheKey"];
  if (
    supportsPromptCacheKey !== undefined &&
    supportsPromptCacheKey !== null &&
    typeof supportsPromptCacheKey !== "boolean"
  ) {
    throw new Error("supportsPromptCacheKey 必须是布尔值");
  }

  return {
    id,
    displayName,
    api: api as ModelApiProtocol,
    baseUrl,
    apiKeyEnv,
    ...(fallbackApiKeyEnvs !== undefined ? { fallbackApiKeyEnvs } : {}),
    ...(thinkingStyle !== undefined ? { thinkingStyle } : {}),
    ...(raw["builtin"] === true ? { builtin: true } : {}),
    ...(typeof supportsPromptCacheKey === "boolean" ? { supportsPromptCacheKey } : {}),
    ...(optionalPositiveInt(raw["timeoutMs"], "timeoutMs", 1) !== undefined
      ? { timeoutMs: optionalPositiveInt(raw["timeoutMs"], "timeoutMs", 1) }
      : {}),
    ...(typeof temperature === "number" ? { temperature } : {}),
    ...(optionalPositiveInt(raw["defaultMaxTokens"], "defaultMaxTokens", 256) !== undefined
      ? { defaultMaxTokens: optionalPositiveInt(raw["defaultMaxTokens"], "defaultMaxTokens", 256) }
      : {}),
    ...(optionalPositiveInt(raw["maxCalls"], "maxCalls", 0) !== undefined
      ? { maxCalls: optionalPositiveInt(raw["maxCalls"], "maxCalls", 0) }
      : {}),
    ...(extraHeaders !== undefined ? { extraHeaders } : {}),
    models
  };
}

function mergeProvider(builtin: ModelProviderConfig | undefined, override: ModelProviderConfig): ModelProviderConfig {
  if (!builtin) {
    return {
      ...override,
      builtin: false,
      models: override.models.map((model) => ({
        ...model,
        thinkingLevels: model.thinkingLevels ? [...model.thinkingLevels] : resolveThinkingLevels(override, model)
      }))
    };
  }
  const merged: ModelProviderConfig = {
    ...builtin,
    ...override,
    id: builtin.id,
    builtin: true,
    apiKeyEnv: override.apiKeyEnv ?? builtin.apiKeyEnv,
    models: override.models.length > 0 ? override.models : builtin.models
  };
  return {
    ...merged,
    models: merged.models.map((model) => ({
      ...model,
      thinkingLevels: model.thinkingLevels ? [...model.thinkingLevels] : resolveThinkingLevels(merged, model)
    }))
  };
}

function cloneProviderForStorage(provider: ModelProviderConfig): ProviderModelConfig[] {
  return provider.models.map((model) => ({ ...model }));
}

function stripProviderForStorage(provider: ModelProviderConfig): Record<string, unknown> {
  const { id: _id, builtin: _builtin, models, ...rest } = provider;
  return {
    ...rest,
    ...(rest.fallbackApiKeyEnvs ? { fallbackApiKeyEnvs: [...rest.fallbackApiKeyEnvs] } : {}),
    ...(rest.extraHeaders ? { extraHeaders: { ...rest.extraHeaders } } : {}),
    models: cloneProviderForStorage({ ...provider, models })
  };
}

export class ModelStore {
  private readonly filePath: string | undefined;
  private readonly clientPrefsPath: string | undefined;
  private readonly warn: (message: string) => void;
  private readonly builtins: readonly ModelProviderConfig[];
  private readonly credentialOptions: CredentialStoreOptions;
  private overrides = new Map<string, ModelProviderConfig>();
  private active: ActiveModelSelection | undefined;

  constructor(options: ModelStoreOptions = {}) {
    this.warn = options.warn ?? (() => {});
    const env = options.env ?? process.env;
    this.filePath =
      options.path === false
        ? undefined
        : typeof options.path === "string"
          ? options.path
          : resolveModelsConfigPath(env);
    this.clientPrefsPath =
      options.clientPrefsPath === false
        ? undefined
        : typeof options.clientPrefsPath === "string"
          ? options.clientPrefsPath
          : resolveClientPrefsPath({ scope: options.clientScope, env });
    this.builtins = cloneBuiltinProviders();
    this.credentialOptions = options.credentials ?? { env };
    this.load();
  }

  /** 重新从磁盘读取配置（损坏文件安全降级并告警） */
  load(): void {
    this.overrides = new Map();
    this.active = undefined;
    if (this.filePath && existsSync(this.filePath)) {
      this.loadSharedModelsFile(this.filePath);
    }
    if (this.clientPrefsPath) {
      const scopedActive = loadClientPrefs({ path: this.clientPrefsPath }).activeModel;
      if (scopedActive) {
        this.active = scopedActive;
      }
    }
  }

  private loadSharedModelsFile(filePath: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    } catch (err: unknown) {
      this.warn(
        `模型配置 '${filePath}' 解析失败，已降级为仅使用内置提供商: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      return;
    }
    if (!isRecord(parsed)) {
      this.warn(`模型配置 '${filePath}' 格式非法，已降级为仅使用内置提供商`);
      return;
    }
    const providers = parsed["providers"];
    if (isRecord(providers)) {
      for (const [key, value] of Object.entries(providers)) {
        try {
          if (!isRecord(value)) {
            throw new Error("提供商配置必须是对象");
          }
          const builtin = this.builtinById(key);
          // 内置提供商允许文件只写覆盖字段，校验前先与内置默认字段合并
          const candidate = builtin ? { ...builtin, ...value, id: key } : value;
          const normalized = normalizeModelProviderConfig(candidate, key);
          if (normalized.id !== key) {
            throw new Error(`providers 键 '${key}' 与内部 id '${normalized.id}' 不一致`);
          }
          this.overrides.set(normalized.id, normalized);
        } catch (err: unknown) {
          this.warn(
            `模型配置中的提供商 '${key}' 无效，已忽略: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
    const activeRaw = parsed["active"];
    if (isRecord(activeRaw)) {
      const providerId = activeRaw["providerId"];
      const modelId = activeRaw["modelId"];
      const thinkingRaw = activeRaw["thinkingLevel"];
      if (typeof providerId === "string" && typeof modelId === "string" && modelId !== "") {
        let thinkingLevel: ThinkingLevel | null | undefined;
        if (thinkingRaw === null || thinkingRaw === undefined) {
          thinkingLevel = thinkingRaw === null ? null : undefined;
        } else if (typeof thinkingRaw === "string" && THINKING_LEVELS.has(thinkingRaw as ThinkingLevel)) {
          thinkingLevel = thinkingRaw as ThinkingLevel;
        }
        this.active = {
          providerId,
          modelId,
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {})
        };
      }
    }
  }

  private saveActive(): void {
    if (this.clientPrefsPath) {
      saveClientPrefsPatch({ activeModel: this.active }, { path: this.clientPrefsPath });
      return;
    }
    this.save();
  }

  private save(): void {
    if (!this.filePath) {
      return;
    }
    const providers: Record<string, unknown> = {};
    for (const [id, provider] of this.overrides) {
      providers[id] = stripProviderForStorage(provider);
    }
    const payload: StoredModelsFile = {
      version: 1,
      ...(!this.clientPrefsPath && this.active ? { active: this.active } : {}),
      providers
    };
    const text = `${JSON.stringify(payload, null, 2)}\n`;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      writeFileSync(this.filePath, text, { encoding: "utf8", mode: 0o600 });
      try {
        unlinkSync(tmp);
      } catch {
        // 忽略临时文件清理失败
      }
    }
  }

  private builtinById(id: string): ModelProviderConfig | undefined {
    return this.builtins.find((provider) => provider.id === id);
  }

  private mergedProvider(id: string): ModelProviderConfig | undefined {
    const builtin = this.builtinById(id);
    const override = this.overrides.get(id);
    if (override) {
      const merged = mergeProvider(builtin, override);
      // 保留用户显式覆盖的模型列表（包括空列表）
      return { ...merged, models: override.models.length > 0 ? merged.models : builtin ? merged.models : [] };
    }
    if (builtin) {
      return mergeProvider(builtin, builtin);
    }
    return undefined;
  }

  listProviders(): ModelProviderConfig[] {
    const ids: string[] = [];
    for (const builtin of this.builtins) {
      ids.push(builtin.id);
    }
    for (const id of this.overrides.keys()) {
      if (!this.builtinById(id)) {
        ids.push(id);
      }
    }
    const out: ModelProviderConfig[] = [];
    for (const id of ids) {
      const provider = this.mergedProvider(id);
      if (provider) out.push(cloneProvider(provider));
    }
    return out;
  }

  getProvider(providerId: string): ModelProviderConfig | undefined {
    const found = this.mergedProvider(providerId);
    return found ? cloneProvider(found) : undefined;
  }

  getActive(): ActiveModelSelection | undefined {
    return this.active ? { ...this.active } : undefined;
  }

  setActiveModel(providerId: string, modelId: string, thinkingLevel?: ThinkingLevel | null): ActiveModelSelection {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error(`未找到提供商 '${providerId}'`);
    }
    if (!provider.models.some((model) => model.id === modelId)) {
      throw new Error(`提供商 '${providerId}' 下未找到模型 '${modelId}'`);
    }
    this.active = {
      providerId,
      modelId,
      thinkingLevel: thinkingLevel ?? null
    };
    this.saveActive();
    return { ...this.active };
  }

  setActiveThinking(thinkingLevel: ThinkingLevel | null): void {
    if (!this.active) {
      return;
    }
    this.active = { ...this.active, thinkingLevel };
    this.saveActive();
  }

  clearActive(): void {
    this.active = undefined;
    this.saveActive();
  }

  private upsertOverride(provider: ModelProviderConfig): void {
    this.overrides.set(provider.id, cloneProvider(provider));
    this.save();
  }

  upsertProvider(config: ModelProviderConfig, apiKey?: string | null): ModelProviderConfig {
    const normalized = normalizeModelProviderConfig(config);
    const existing = this.getProvider(normalized.id);
    const builtin = this.builtinById(normalized.id);
    // 更新提供商但未提供模型列表时保留已有模型；不允许把已有列表清空为 0
    const models =
      normalized.models.length > 0
        ? normalized.models
        : existing && existing.models.length > 0
          ? existing.models
          : normalized.models;
    const next: ModelProviderConfig = {
      ...normalized,
      builtin: builtin !== undefined,
      apiKeyEnv:
        config.apiKeyEnv ??
        existing?.apiKeyEnv ??
        builtin?.apiKeyEnv ??
        normalized.apiKeyEnv,
      models
    };
    if (apiKey === null) {
      deleteUserCredential(next.apiKeyEnv ?? defaultApiKeyEnvName(next.id), this.credentialOptions);
    } else if (typeof apiKey === "string" && apiKey.trim() !== "") {
      saveUserCredential(next.apiKeyEnv ?? defaultApiKeyEnvName(next.id), apiKey.trim(), this.credentialOptions);
    }
    this.upsertOverride(next);
    return this.getProvider(next.id) ?? next;
  }

  deleteProvider(providerId: string): boolean {
    const builtin = this.builtinById(providerId);
    if (builtin) {
      if (!this.overrides.has(providerId)) {
        return false;
      }
      this.overrides.delete(providerId);
      this.save();
      return true;
    }
    if (!this.overrides.has(providerId)) {
      return false;
    }
    this.overrides.delete(providerId);
    if (this.active?.providerId === providerId) {
      this.active = undefined;
      this.saveActive();
    }
    this.save();
    return true;
  }

  resetProvider(providerId: string): ModelProviderConfig | undefined {
    const builtin = this.builtinById(providerId);
    if (!builtin) {
      this.deleteProvider(providerId);
      return undefined;
    }
    if (this.overrides.has(providerId)) {
      this.overrides.delete(providerId);
      this.save();
    }
    const provider = this.getProvider(providerId);
    if (this.active?.providerId === providerId && provider) {
      const activeModelId = this.active.modelId;
      if (!provider.models.some((model) => model.id === activeModelId)) {
        this.active = {
          providerId,
          modelId: provider.models[0]?.id ?? activeModelId,
          thinkingLevel: null
        };
        if (!provider.models[0]) {
          this.active = undefined;
        }
        this.saveActive();
      }
    }
    return provider;
  }

  adoptProviderModels(providerId: string, models: readonly ProviderModelConfig[]): ModelProviderConfig {
    const provider = this.getProvider(providerId);
    if (!provider) {
      throw new Error(`未找到提供商 '${providerId}'`);
    }
    if (models.length === 0 && provider.models.length > 0) {
      throw new Error("已有模型列表不能清空为 0 个；请至少保留一个模型");
    }
    const existingById = new Map(provider.models.map((model) => [model.id, model]));
    const mergedModels: ProviderModelConfig[] = [];
    const seen = new Set<string>();
    for (const candidate of models) {
      const id = candidate.id.trim();
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      const existing = existingById.get(id);
      mergedModels.push(
        existing
          ? { ...candidate, ...existing, id }
          : { ...candidate, id }
      );
    }
    if (mergedModels.length === 0 && provider.models.length > 0) {
      throw new Error("已有模型列表不能清空为 0 个；请至少保留一个模型");
    }
    const next = this.upsertProvider({ ...provider, models: mergedModels });
    return next;
  }
}
