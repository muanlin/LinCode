/**
 * LinCode - 统一模型管理器插件 (model-manager)
 *
 * 合并原 model-openai / model-anthropic / model-presets / model-switcher，
 * 同时提供 ModelProviderKey（稳定热切换动态代理）与 ModelSwitcherKey（含统一模型管理能力）。
 * 单一配置文件：~/.lincode/models.json（可被 LINCODE_MODELS_CONFIG_PATH 覆盖）。
 */

import { existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { PLUGIN_API_VERSION, definePlugin, type Disposer, type PluginDefinition } from "../../contracts/plugin.ts";
import type {
  DiscoveredModelInfo,
  ModelCatalogEntry,
  ModelDiscoveryRequest,
  ModelProvider,
  ModelProviderConfig,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ProviderModelConfig,
  ProviderSummary,
  ThinkingLevel
} from "../../contracts/model.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  type CommandRegistry,
  type DialogService,
  type SlashCommandIo,
  type ModelSwitcherService
} from "../../contracts/services.ts";
import { ModelStore, resolveModelsConfigPath, type ModelStoreOptions } from "../../model/model-store.ts";
import { resolveThinkingLevels } from "../../model/builtin-providers.ts";
import { createProtocolProvider } from "../../model/provider-factory.ts";
import { discoverAvailableModels, filterDiscoveredModels, isModelApiProtocol } from "../../model/model-discovery.ts";
import { resolveModelContextSpecs } from "../../model/model-specs.ts";
import {
  deleteUserCredential,
  getMaskedUserCredential,
  getUserCredentialSource,
  resolveCredentialsPath,
  resolveUserCredential,
  saveUserCredential,
  type CredentialStoreOptions
} from "../../model/user-credentials.ts";
import {
  buildApiKeyModalSpec,
  buildModelsModalSpec,
  buildThinkingModalSpec,
  formatThinkingOptionLabel,
  openDiscoveryFlowModal
} from "./modals.ts";

export interface ModelManagerConfig {
  /** 可选：启动时临时覆盖激活提供商（不自动持久化，供测试或 --patch 使用） */
  providerId?: string | undefined;
  modelId?: string | undefined;
  thinkingLevel?: ThinkingLevel | null | undefined;
  /** 可选：覆盖 ~/.lincode/models.json 路径 */
  configPath?: string | undefined;
  /** 可选：覆盖 ~/.lincode/credentials.json 路径 */
  credentialsPath?: string | undefined;
}

const THINKING_LEVEL_SET = new Set<ThinkingLevel>(["enabled", "disabled", "low", "medium", "high", "max"]);

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const value = raw[key];
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  return value.trim();
}

function parseThinkingLevel(raw: unknown): ThinkingLevel | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === "string" && THINKING_LEVEL_SET.has(raw as ThinkingLevel)) {
    return raw as ThinkingLevel;
  }
  throw new Error("model-manager.thinkingLevel 仅支持 enabled | disabled | low | medium | high | max | null");
}

function maskKey(key: string): string {
  return key.length > 8 ? `${key.slice(0, 3)}...${key.slice(-4)}` : "****";
}

function formatTokenCapacity(value: number | undefined): string {
  if (value === undefined) return "";
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function formatCapacity(contextWindow?: number, maxOutputTokens?: number): string {
  return [formatTokenCapacity(contextWindow), formatTokenCapacity(maxOutputTokens)].filter(Boolean).join(" · ");
}

export function createModelManagerPlugin(): PluginDefinition<ModelManagerConfig> {
  return definePlugin({
    id: "model-manager",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "统一模型管理器",
    description: "管理服务商、API 密钥、模型探测、思考强度与热切换。",
    category: "core",
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [ModelProviderKey, ModelSwitcherKey],

    validateConfig(raw: unknown): ModelManagerConfig {
      if (raw === undefined || raw === null) {
        return {};
      }
      if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("model-manager 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      return {
        providerId: optionalString(r, "providerId"),
        modelId: optionalString(r, "modelId"),
        ...(r["thinkingLevel"] !== undefined ? { thinkingLevel: parseThinkingLevel(r["thinkingLevel"]) } : {}),
        configPath: optionalString(r, "configPath"),
        credentialsPath: optionalString(r, "credentialsPath")
      };
    },

    activate(ctx, config) {
      const storeOptions: ModelStoreOptions = {
        ...(config.configPath !== undefined ? { path: config.configPath } : {}),
        ...(config.credentialsPath !== undefined ? { credentials: { path: config.credentialsPath } } : {}),
        warn: (message) => ctx.logger.warn(message)
      };
      const store = new ModelStore(storeOptions);
      const credentialOptions: CredentialStoreOptions = config.credentialsPath
        ? { path: config.credentialsPath }
        : {};
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const listeners = new Set<(provider: ModelProvider) => void>();

      let activeSelection = store.getActive();
      let underlying: ModelProvider | undefined;

      const providerKeyEnvNames = (provider: ModelProviderConfig): string[] => {
        const names: string[] = [];
        if (provider.apiKeyEnv) names.push(provider.apiKeyEnv);
        for (const fallback of provider.fallbackApiKeyEnvs ?? []) {
          if (!names.includes(fallback)) names.push(fallback);
        }
        if (names.length === 0) names.push("API_KEY");
        return names;
      };

      const resolveProviderKey = (provider: ModelProviderConfig): string | undefined => {
        for (const envName of providerKeyEnvNames(provider)) {
          const value = resolveUserCredential(envName, process.env, credentialOptions);
          if (value) return value;
        }
        return undefined;
      };

      const activeProviderAndModel = (): { provider: ModelProviderConfig; model: ProviderModelConfig } | undefined => {
        if (!activeSelection) return undefined;
        const provider = store.getProvider(activeSelection.providerId);
        const model = provider?.models.find((item) => item.id === activeSelection?.modelId);
        return provider && model ? { provider, model } : undefined;
      };

      const fallbackSelection = (): { providerId: string; modelId: string } | undefined => {
        for (const provider of store.listProviders()) {
          if (provider.models.length === 0) continue;
          if (resolveProviderKey(provider) === undefined) continue;
          return { providerId: provider.id, modelId: provider.models[0]!.id };
        }
        return undefined;
      };

      const normalizeActive = (persist: boolean): void => {
        const current = activeProviderAndModel();
        if (current) return;
        const hadSelection = activeSelection !== undefined;
        const fallback = fallbackSelection();
        activeSelection = fallback
          ? { providerId: fallback.providerId, modelId: fallback.modelId, thinkingLevel: null }
          : undefined;
        if (persist) {
          if (fallback) {
            store.setActiveModel(fallback.providerId, fallback.modelId, null);
          } else if (hadSelection) {
            store.clearActive();
          }
        }
      };

      // 应用启动时临时覆盖（供测试或 --patch 使用）
      if (config.providerId) {
        const provider = store.getProvider(config.providerId);
        if (!provider) {
          throw new Error(`model-manager 配置的提供商 '${config.providerId}' 不存在`);
        }
        const model = config.modelId
          ? provider.models.find((item) => item.id === config.modelId)
          : provider.models[0];
        if (!model) {
          throw new Error(
            `model-manager 配置的模型 '${config.providerId}/${config.modelId ?? ""}' 不存在`
          );
        }
        activeSelection = {
          providerId: provider.id,
          modelId: model.id,
          ...(config.thinkingLevel !== undefined ? { thinkingLevel: config.thinkingLevel } : {})
        };
      } else if (activeSelection) {
        const provider = store.getProvider(activeSelection.providerId);
        const model = provider?.models.find((item) => item.id === activeSelection?.modelId);
        if (!provider || !model) {
          activeSelection = undefined;
        }
      }
      normalizeActive(false);

      let fastModelTarget: string | undefined;
      let fastProviderCache: { target: string; provider: ModelProvider } | undefined;
      const rebuildUnderlying = (): void => {
        underlying = undefined;
        const current = activeProviderAndModel();
        if (!current) return;
        const key = resolveProviderKey(current.provider);
        if (!key) return;
        try {
          underlying = createProtocolProvider(
            current.provider,
            current.model,
            key,
            activeSelection?.thinkingLevel === null || activeSelection?.thinkingLevel === undefined
              ? undefined
              : activeSelection.thinkingLevel
          );
        } catch (err: unknown) {
          ctx.logger.warn(
            `初始化模型 '${current.provider.id}/${current.model.id}' 失败: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
          underlying = undefined;
        }
      };
      rebuildUnderlying();

      const unconfiguredError = (): Error => {
        const current = activeProviderAndModel();
        if (!current) {
          return new Error("尚未配置模型：请使用 /models 或 Web 模型面板添加提供商与 API Key");
        }
        return new Error(
          `模型 '${current.provider.displayName}:${current.model.id}' 尚未配置 API Key（环境变量 ${providerKeyEnvNames(current.provider).join(" 或 ")}），请使用 /models 配置`
        );
      };

      const dynamicProvider: ModelProvider = {
        get name() {
          const current = activeProviderAndModel();
          return current ? `${current.provider.displayName}:${current.model.id}` : "未配置模型";
        },
        get thinkingLevel() {
          if (underlying?.thinkingLevel !== undefined) return underlying.thinkingLevel;
          if (activeSelection?.thinkingLevel !== undefined && activeSelection.thinkingLevel !== null) {
            return activeSelection.thinkingLevel;
          }
          return activeProviderAndModel()?.model.thinking;
        },
        get contextWindow() {
          if (underlying?.contextWindow !== undefined) return underlying.contextWindow;
          const current = activeProviderAndModel();
          if (!current) return undefined;
          return resolveModelContextSpecs(current.model.id, current.model).contextWindow;
        },
        get maxOutputTokens() {
          if (underlying?.maxOutputTokens !== undefined) return underlying.maxOutputTokens;
          const current = activeProviderAndModel();
          if (!current) return undefined;
          return resolveModelContextSpecs(current.model.id, current.model).maxOutputTokens;
        },
        async complete(request: ModelRequest): Promise<ModelResponse> {
          if (!underlying) {
            throw unconfiguredError();
          }
          return await underlying.complete(request);
        },
        async *completeStream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
          if (!underlying) {
            throw unconfiguredError();
          }
          if (!underlying.completeStream) {
            const response = await underlying.complete(request);
            yield { type: "done", response };
            return;
          }
          yield* underlying.completeStream(request);
        }
      };

      const entryFor = (
        provider: ModelProviderConfig,
        model: ProviderModelConfig,
        active: boolean
      ): ModelCatalogEntry => {
        const specs = resolveModelContextSpecs(model.id, {
          contextWindow: model.contextWindow,
          maxOutputTokens: model.maxOutputTokens,
          defaultMaxTokens: model.defaultMaxTokens
        });
        return {
          id: `${provider.id}/${model.id}`,
          providerKind: provider.id,
          providerLabel: provider.displayName,
          model: model.id,
          displayName: `${provider.displayName}:${model.id}`,
          description: model.description ?? "",
          envNames: providerKeyEnvNames(provider),
          ...specs,
          ...(model.thinking !== undefined ? { thinking: model.thinking } : {}),
          thinkingLevels: resolveThinkingLevels(provider, model),
          configured: resolveProviderKey(provider) !== undefined,
          active
        };
      };

      const currentEntry = (): ModelCatalogEntry | undefined => {
        const current = activeProviderAndModel();
        return current ? entryFor(current.provider, current.model, true) : undefined;
      };

      const summarize = (provider: ModelProviderConfig): ProviderSummary => {
        const envNames = providerKeyEnvNames(provider);
        const key = resolveProviderKey(provider);
        let apiKeySource: "stored" | "env" | "missing" = "missing";
        for (const envName of envNames) {
          const source = getUserCredentialSource(envName, process.env, credentialOptions);
          if (source === "stored") {
            apiKeySource = "stored";
            break;
          }
          if (source === "env") {
            apiKeySource = "env";
          }
        }
        const isActive = activeSelection?.providerId === provider.id;
        return {
          ...provider,
          models: provider.models,
          hasApiKey: key !== undefined,
          ...(key !== undefined ? { maskedApiKey: maskKey(key) } : {}),
          apiKeySource,
          active: isActive,
          ...(isActive && activeSelection ? { activeModelId: activeSelection.modelId } : {})
        };
      };

      const notifyChanged = (): void => {
        for (const listener of [...listeners]) {
          try {
            listener(dynamicProvider);
          } catch {
            // 观察者异常不阻断切换流程
          }
        }
        void ctx
          .emit("model:switched", {
            provider: dynamicProvider,
            name: dynamicProvider.name,
            presetId: activeSelection
              ? `${activeSelection.providerId}/${activeSelection.modelId}`
              : undefined,
            thinkingLevel: dynamicProvider.thinkingLevel
          })
          .catch(() => {});
      };

      const persistActiveThinking = (level: ThinkingLevel | null): void => {
        if (!activeSelection) return;
        if (store.getActive()) {
          store.setActiveThinking(level);
        } else {
          store.setActiveModel(activeSelection.providerId, activeSelection.modelId, level);
        }
      };

      const resolveTarget = (target: string): { provider: ModelProviderConfig; model: ProviderModelConfig } => {
        const query = target.trim();
        if (query === "") {
          throw new Error("请指定目标模型 ID（如 deepseek/deepseek-v4-pro 或 deepseek-v4-pro）");
        }
        const providers = store.listProviders();
        const slash = query.indexOf("/");
        if (slash > 0) {
          const providerId = query.slice(0, slash);
          const modelId = query.slice(slash + 1);
          const provider = providers.find((item) => item.id === providerId);
          const model = provider?.models.find((item) => item.id === modelId);
          if (!provider || !model) {
            throw new Error(`未找到模型 '${query}'，输入 /models 查看全部可用提供商与模型`);
          }
          return { provider, model };
        }
        const directProvider = providers.find((item) => item.id === query);
        if (directProvider && directProvider.models.length > 0) {
          const activeModel =
            activeSelection?.providerId === directProvider.id
              ? directProvider.models.find((item) => item.id === activeSelection?.modelId)
              : undefined;
          return { provider: directProvider, model: activeModel ?? directProvider.models[0]! };
        }
        const lower = query.toLowerCase();
        const candidates: Array<{ provider: ModelProviderConfig; model: ProviderModelConfig }> = [];
        for (const provider of providers) {
          for (const model of provider.models) {
            if (model.id.toLowerCase() === lower) {
              candidates.push({ provider, model });
            }
          }
        }
        if (candidates.length === 0) {
          throw new Error(`未找到模型 '${query}'，输入 /models 查看全部可用提供商与模型`);
        }
        const preferred =
          candidates.find((item) => item.provider.id === activeSelection?.providerId) ?? candidates[0]!;
        return preferred;
      };

      const service: ModelSwitcherService = {
        getCurrentModel() {
          return dynamicProvider;
        },
        listEntries() {
          const entries: ModelCatalogEntry[] = [];
          for (const provider of store.listProviders()) {
            for (const model of provider.models) {
              const isActive =
                activeSelection?.providerId === provider.id && activeSelection?.modelId === model.id;
              entries.push(entryFor(provider, model, isActive));
            }
          }
          return entries;
        },
        listProviders() {
          return store.listProviders().map(summarize);
        },
        getProvider(providerId: string) {
          return store.getProvider(providerId);
        },
        upsertProvider(config: ModelProviderConfig, apiKey?: string | null) {
          store.upsertProvider(config, apiKey);
          normalizeActive(true);
          rebuildUnderlying();
          notifyChanged();
          const updated = store.getProvider(config.id);
          if (!updated) {
            throw new Error(`保存提供商 '${config.id}' 失败`);
          }
          return summarize(updated);
        },
        deleteProvider(providerId: string) {
          const changed = store.deleteProvider(providerId);
          normalizeActive(true);
          rebuildUnderlying();
          if (changed) notifyChanged();
          return changed;
        },
        resetProvider(providerId: string) {
          const provider = store.resetProvider(providerId);
          normalizeActive(true);
          rebuildUnderlying();
          if (provider) notifyChanged();
          return provider ? summarize(provider) : undefined;
        },
        async discoverModels(request: ModelDiscoveryRequest): Promise<readonly DiscoveredModelInfo[]> {
          return await discoverAvailableModels(request, {
            resolveProvider: (providerId) => store.getProvider(providerId),
            resolveApiKey: (provider) => resolveProviderKey(provider)
          });
        },
        adoptProviderModels(providerId: string, models: readonly ProviderModelConfig[]) {
          const provider = store.adoptProviderModels(providerId, models);
          normalizeActive(true);
          rebuildUnderlying();
          notifyChanged();
          return summarize(provider);
        },
        getActiveSelection() {
          return activeSelection ? { ...activeSelection } : undefined;
        },
        switchModel(target: string, thinkingLevel?: ThinkingLevel | null) {
          const { provider, model } = resolveTarget(target);
          const envNames = providerKeyEnvNames(provider);
          if (!resolveProviderKey(provider)) {
            throw new Error(
              `切换 '${provider.id}/${model.id}' 失败：未检测到环境变量 ${envNames.join(" 或 ")}，请先配置 API Key`
            );
          }
          const supported = resolveThinkingLevels(provider, model);
          let effective: ThinkingLevel | undefined;
          if (thinkingLevel === null) {
            effective = undefined;
          } else if (thinkingLevel !== undefined) {
            if (!supported.includes(thinkingLevel)) {
              throw new Error(
                `模型 '${provider.id}/${model.id}' 不支持思考强度 '${thinkingLevel}'，可选: ${
                  supported.length > 0 ? supported.join(" / ") : "(不支持)"
                }`
              );
            }
            effective = thinkingLevel;
          } else {
            const sameActive =
              activeSelection?.providerId === provider.id && activeSelection?.modelId === model.id;
            effective =
              sameActive &&
              activeSelection?.thinkingLevel !== undefined &&
              activeSelection.thinkingLevel !== null
                ? activeSelection.thinkingLevel
                : model.thinking;
          }
          activeSelection = {
            providerId: provider.id,
            modelId: model.id,
            thinkingLevel: effective ?? null
          };
          store.setActiveModel(provider.id, model.id, effective ?? null);
          rebuildUnderlying();
          notifyChanged();
          const entry = currentEntry();
          if (!entry) {
            throw new Error(`切换模型 '${provider.id}/${model.id}' 失败`);
          }
          return { provider: dynamicProvider, entry };
        },
        getSupportedThinkingLevels(presetId?: string) {
          if (presetId !== undefined) {
            const slash = presetId.indexOf("/");
            if (slash > 0) {
              const provider = store.getProvider(presetId.slice(0, slash));
              const model = provider?.models.find((item) => item.id === presetId.slice(slash + 1));
              if (provider && model) return resolveThinkingLevels(provider, model);
            }
          }
          const current = activeProviderAndModel();
          return current ? resolveThinkingLevels(current.provider, current.model) : [];
        },
        setThinkingLevel(level?: ThinkingLevel) {
          const current = activeProviderAndModel();
          if (!current) {
            throw new Error("当前没有激活的模型，请先使用 /models 切换模型");
          }
          const supported = resolveThinkingLevels(current.provider, current.model);
          if (supported.length === 0) {
            throw new Error(
              `当前模型 '${dynamicProvider.name}' 不支持调整思考强度`
            );
          }
          const target = level ?? null;
          if (target !== null && !supported.includes(target)) {
            throw new Error(
              `无效思考强度 '${target}'，可选: ${supported.map((item) => formatThinkingOptionLabel(item)).join(" / ")}`
            );
          }
          activeSelection = {
            providerId: current.provider.id,
            modelId: current.model.id,
            thinkingLevel: target
          };
          persistActiveThinking(target);
          rebuildUnderlying();
          notifyChanged();
          const entry = currentEntry();
          if (!entry) {
            throw new Error("设置思考强度失败");
          }
          return { provider: dynamicProvider, entry };
        },
        setApiKey(envName: string, apiKey: string) {
          const cleanEnv = envName.trim();
          const cleanKey = apiKey.trim();
          if (cleanEnv === "") {
            throw new Error("环境变量名不能为空");
          }
          if (cleanKey === "") {
            throw new Error("API Key 不能为空");
          }
          saveUserCredential(cleanEnv, cleanKey, credentialOptions);
          let reloadedActive = false;
          let current = activeProviderAndModel();
          if (!current) {
            normalizeActive(true);
            current = activeProviderAndModel();
          }
          if (current && providerKeyEnvNames(current.provider).includes(cleanEnv)) {
            rebuildUnderlying();
            reloadedActive = true;
            notifyChanged();
          }
          return { updatedEnvName: cleanEnv, reloadedActive };
        },
        getMaskedApiKey(envName: string) {
          return getMaskedUserCredential(envName, process.env, credentialOptions);
        },
        getFastModel(): ModelProvider | undefined {
          const target = fastModelTarget ?? process.env["LINCODE_FAST_MODEL"]?.trim();
          if (!target) {
            return undefined;
          }
          if (fastProviderCache && fastProviderCache.target === target) {
            return fastProviderCache.provider;
          }
          try {
            const { provider, model } = resolveTarget(target);
            const apiKey = resolveProviderKey(provider);
            if (!apiKey) {
              return undefined;
            }
            const built = createProtocolProvider(provider, model, apiKey, undefined);
            fastProviderCache = { target, provider: built };
            return built;
          } catch {
            return undefined;
          }
        },
        getFastModelId(): string | undefined {
          return fastModelTarget ?? process.env["LINCODE_FAST_MODEL"]?.trim() ?? undefined;
        },
        setFastModel(target: string | null) {
          if (target === null || target.trim() === "") {
            fastModelTarget = undefined;
            fastProviderCache = undefined;
            return {};
          }
          const { provider, model } = resolveTarget(target.trim());
          const apiKey = resolveProviderKey(provider);
          if (!apiKey) {
            const envNames = providerKeyEnvNames(provider);
            throw new Error(
              `配置轻量辅助模型 '${provider.id}/${model.id}' 失败：未检测到 API Key (${envNames.join(" / ")})`
            );
          }
          const canonical = `${provider.id}/${model.id}`;
          const built = createProtocolProvider(provider, model, apiKey, undefined);
          fastModelTarget = canonical;
          fastProviderCache = { target: canonical, provider: built };
          return { provider: built, entry: entryFor(provider, model, false) };
        },
        onChange(listener: (provider: ModelProvider) => void): Disposer {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }
      };

      ctx.provide(ModelProviderKey, dynamicProvider);
      ctx.provide(ModelSwitcherKey, service);

      // 监听 ~/.lincode/models.json 与 credentials.json 外部变更，实时重载并广播 models:updated
      const watchedFiles = new Set<string>();
      const watchDirs = new Set<string>();
      const modelsFilePath = config.configPath ?? resolveModelsConfigPath();
      const credsFilePath = config.credentialsPath ?? resolveCredentialsPath();
      if (modelsFilePath) {
        watchedFiles.add(basename(modelsFilePath).toLowerCase());
        watchDirs.add(dirname(modelsFilePath));
      }
      if (credsFilePath) {
        watchedFiles.add(basename(credsFilePath).toLowerCase());
        watchDirs.add(dirname(credsFilePath));
      }
      const watchers: FSWatcher[] = [];
      let reloadTimer: ReturnType<typeof setTimeout> | undefined;
      const scheduleExternalReload = (): void => {
        if (reloadTimer) clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => {
          reloadTimer = undefined;
          try {
            store.load();
            activeSelection = store.getActive();
            normalizeActive(false);
            rebuildUnderlying();
            void ctx.emit("models:updated", { reason: "config-file-changed" });
          } catch (err: unknown) {
            ctx.logger.warn(`热重载模型配置失败: ${err instanceof Error ? err.message : String(err)}`);
          }
        }, 250);
        reloadTimer.unref?.();
      };
      for (const dir of watchDirs) {
        try {
          if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true });
          }
          const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
            if (!filename || watchedFiles.has(String(filename).toLowerCase())) {
              scheduleExternalReload();
            }
          });
          watcher.on("error", () => {
            // 忽略平台文件监听瞬时错误
          });
          watchers.push(watcher);
        } catch {
          // 不可写或不支持监听的目录静默跳过
        }
      }

      ctx.onDispose(() => {
        if (reloadTimer) {
          clearTimeout(reloadTimer);
          reloadTimer = undefined;
        }
        for (const watcher of watchers) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
        watchers.length = 0;
        listeners.clear();
      });

      if (!commands) {
        return;
      }

      const printEntries = (io: SlashCommandIo): void => {
        const entries = service.listEntries();
        io.raw("");
        io.raw(`可用提供商与模型 (当前: ${service.getCurrentModel().name}):`);
        let lastProvider = "";
        for (const entry of entries) {
          if (entry.providerLabel !== lastProvider) {
            io.raw(`  [${entry.providerLabel}]`);
            lastProvider = entry.providerLabel;
          }
          const mark = entry.active ? "*" : " ";
          const status = entry.configured
            ? "就绪"
            : `需 ${entry.envNames[0] ?? "API_KEY"}`;
          const capacity = formatCapacity(entry.contextWindow, entry.maxOutputTokens);
          io.raw(
            `    ${mark} ${entry.id}  (${status})${capacity ? `  [${capacity}]` : ""}  ${entry.description}`
          );
        }
        io.raw("  用法: /models <provider>/<model> 或 /models <model>");
        io.raw("  子命令: providers | add <id> <baseUrl> [api] [apiKey] | remove <id> | discover <providerId|baseUrl> [keyword] | use <provider/model>");
        io.raw("");
      };

      const printProviders = (io: SlashCommandIo): void => {
        const providers = service.listProviders();
        if (providers.length === 0) {
          io.info("当前没有可用提供商。");
          return;
        }
        io.raw("");
        for (const provider of providers) {
          const keyStatus = !provider.hasApiKey
            ? "未配置"
            : provider.apiKeySource === "stored"
              ? "已保存"
              : "环境变量";
          io.raw(
            `  [${provider.id}] ${provider.displayName} · ${provider.api} · ${provider.baseUrl}${provider.active ? " · 当前" : ""}`
          );
          io.raw(
            `       Key: ${keyStatus} (${provider.apiKeyEnv ?? "API_KEY"})${provider.maskedApiKey ? ` ${provider.maskedApiKey}` : ""} · 模型 ${provider.models.length}${provider.models.length > 0 ? `: ${provider.models.map((model) => model.id).join(", ")}` : ""}`
          );
        }
        io.raw("");
      };

      const printDiscovery = (
        io: SlashCommandIo,
        providerLabel: string,
        models: readonly DiscoveredModelInfo[]
      ): void => {
        if (models.length === 0) {
          io.info(`提供商 '${providerLabel}' 没有返回可用模型。`);
          return;
        }
        io.raw("");
        io.raw(`提供商 '${providerLabel}' 可用模型 (共 ${models.length} 个):`);
        for (const model of models) {
          const capacity = formatCapacity(model.contextWindow, model.maxOutputTokens);
          io.raw(
            `  ${model.id}${model.name !== model.id ? ` (${model.name})` : ""}${capacity ? `  [${capacity}]` : ""}`
          );
        }
        io.raw("  用法: /models use <providerId>/<modelId> 立即启用");
        io.raw("");
      };

      const performSwitch = (
        target: string,
        io: SlashCommandIo,
        options: { allowPrompts: boolean }
      ): void => {
        const entry = service.listEntries().find((item) => {
          const lower = target.toLowerCase();
          return (
            item.id.toLowerCase() === lower ||
            item.model.toLowerCase() === lower ||
            item.displayName.toLowerCase() === lower ||
            `${item.providerKind}:${item.model}`.toLowerCase() === lower
          );
        });
        if (options.allowPrompts && dialog && entry) {
          if (!entry.configured && entry.envNames.length > 0) {
            dialog.openModal(buildApiKeyModalSpec(service, entry, dialog, io, true));
            return;
          }
          if ((entry.thinkingLevels?.length ?? 0) > 0) {
            dialog.openModal(buildThinkingModalSpec(service, entry, dialog, io, false));
            return;
          }
        }
        try {
          const res = service.switchModel(target);
          io.info(`已切换模型为 '${res.provider.name}'。`);
        } catch (err: unknown) {
          io.error(err instanceof Error ? err.message : String(err));
        }
      };

      const switchOrAdopt = async (target: string, io: SlashCommandIo): Promise<void> => {
        try {
          const res = service.switchModel(target);
          io.info(`已切换模型为 '${res.provider.name}'。`);
          return;
        } catch (err: unknown) {
          const slash = target.indexOf("/");
          if (slash <= 0) {
            io.error(err instanceof Error ? err.message : String(err));
            return;
          }
          const providerId = target.slice(0, slash);
          const modelId = target.slice(slash + 1);
          const provider = service.getProvider(providerId);
          if (!provider || provider.models.some((model) => model.id === modelId)) {
            io.error(err instanceof Error ? err.message : String(err));
            return;
          }
          try {
            const discovered = await service.discoverModels({ providerId });
            const found = discovered.find((model) => model.id === modelId);
            if (!found) {
              io.error(`提供商 '${providerId}' 未返回模型 '${modelId}'`);
              return;
            }
            service.upsertProvider({
              ...provider,
              models: [
                ...provider.models,
                {
                  id: found.id,
                  ...(found.name !== found.id ? { displayName: found.name } : {}),
                  ...(found.contextWindow !== undefined ? { contextWindow: found.contextWindow } : {}),
                  ...(found.maxOutputTokens !== undefined ? { maxOutputTokens: found.maxOutputTokens } : {})
                }
              ]
            });
            const res = service.switchModel(target);
            io.info(`已采纳并切换模型为 '${res.provider.name}'。`);
          } catch (discoverErr: unknown) {
            io.error(discoverErr instanceof Error ? discoverErr.message : String(discoverErr));
          }
        }
      };

      const handleModelsCommand = async ({
        rawArgs,
        io
      }: {
        rawArgs: string;
        io: SlashCommandIo;
      }): Promise<void> => {
        const raw = rawArgs.trim();
        if (raw === "") {
          if (dialog) {
            dialog.openModal(buildModelsModalSpec(service, dialog, io));
            return;
          }
          printEntries(io);
          return;
        }
        const parts = raw.split(/\s+/);
        const sub = (parts[0] ?? "").toLowerCase();
        if (sub === "fast") {
          const arg = parts.slice(1).join(" ").trim();
          if (!arg) {
            const curFast = service.getFastModelId?.();
            io.info(
              curFast
                ? `当前轻量辅助模型（用于上下文压缩/摘要）: ${curFast}。使用 /models fast off 关闭。`
                : "当前未配置轻量辅助模型（默认复用主模型）。用法: /models fast <provider/model> | /models fast off"
            );
            return;
          }
          if (arg.toLowerCase() === "off" || arg.toLowerCase() === "clear" || arg.toLowerCase() === "none") {
            service.setFastModel?.(null);
            io.info("已关闭轻量辅助模型路由，上下文压缩将复用当前主模型。");
            return;
          }
          try {
            const res = service.setFastModel?.(arg);
            io.info(`已设置轻量辅助模型: ${res?.entry?.id ?? arg}（上下文压缩与摘要将自动路由至该模型）。`);
          } catch (err: unknown) {
            io.error(err instanceof Error ? err.message : String(err));
          }
          return;
        }
        if (sub === "providers") {
          printProviders(io);
          return;
        }
        if (sub === "add") {
          const providerId = parts[1];
          const baseUrl = parts[2];
          if (!providerId || !baseUrl) {
            io.warn("用法: /models add <providerId> <baseUrl> [api] [apiKey]");
            return;
          }
          const apiCandidate = parts[3] ?? "openai-completions";
          if (!isModelApiProtocol(apiCandidate)) {
            io.warn("api 仅支持 openai-completions | anthropic-messages | google-generative-ai");
            return;
          }
          if (!/^https?:\/\//i.test(baseUrl)) {
            io.warn("baseUrl 必须以 http:// 或 https:// 开头");
            return;
          }
          const apiKey = parts[4];
          try {
            const existing = service.getProvider(providerId);
            const config: ModelProviderConfig = existing
              ? { ...existing, baseUrl, api: apiCandidate }
              : {
                  id: providerId,
                  displayName: providerId,
                  api: apiCandidate,
                  baseUrl,
                  thinkingStyle: "none",
                  models: []
                };
            const summary = service.upsertProvider(config, apiKey);
            io.info(
              `已保存提供商 '${summary.id}'（${summary.api} · ${summary.baseUrl} · 凭证 ${summary.apiKeyEnv ?? "API_KEY"}）。使用 /models discover ${summary.id} 查找可用模型。`
            );
          } catch (err: unknown) {
            io.error(err instanceof Error ? err.message : String(err));
          }
          return;
        }
        if (sub === "remove") {
          const providerId = parts[1];
          if (!providerId) {
            io.warn("用法: /models remove <providerId>");
            return;
          }
          const before = service.getProvider(providerId);
          if (!before) {
            io.warn(`未找到提供商 '${providerId}'`);
            return;
          }
          const changed = service.deleteProvider(providerId);
          if (changed) {
            io.info(`已删除或重置提供商 '${providerId}'。`);
          } else {
            io.info(`内置提供商 '${providerId}' 已是默认配置。`);
          }
          return;
        }
        if (sub === "discover") {
          const target = parts[1];
          if (!target) {
            io.warn("用法: /models discover <providerId|baseUrl> [keyword]");
            return;
          }
          const keyword = parts.slice(2).join(" ");
          const isUrl = /^https?:\/\//i.test(target);
          try {
            const models = await service.discoverModels(
              isUrl ? { baseUrl: target } : { providerId: target }
            );
            if (!isUrl && dialog) {
              openDiscoveryFlowModal(service, dialog, io, target);
              return;
            }
            const filtered = filterDiscoveredModels(models, keyword);
            printDiscovery(io, isUrl ? target : target, filtered);
          } catch (err: unknown) {
            io.error(err instanceof Error ? err.message : String(err));
          }
          return;
        }
        if (sub === "use") {
          const target = parts.slice(1).join(" ");
          if (!target) {
            io.warn("用法: /models use <providerId>/<modelId>");
            return;
          }
          await switchOrAdopt(target, io);
          return;
        }
        performSwitch(raw, io, { allowPrompts: true });
      };

      ctx.onDispose(
        commands.register({
          name: "/models",
          aliases: ["/model"],
          description: "管理提供商、切换模型与查找可用模型",
          usage:
            "/models [providers|add <id> <baseUrl> [api] [apiKey]|remove <id>|discover <providerId|baseUrl> [keyword]|use <provider/model>]",
          execute: async (cmdCtx) => {
            await handleModelsCommand({ rawArgs: cmdCtx.rawArgs, io: cmdCtx.io });
          }
        })
      );

      ctx.onDispose(
        commands.register({
          name: "/thinking",
          aliases: ["/think"],
          description: "调整模型思考强度",
          usage: "/thinking [档位]",
          execute: ({ rawArgs, io }) => {
            const activeEntry = service.listEntries().find((entry) => entry.active);
            if (!activeEntry || (activeEntry.thinkingLevels?.length ?? 0) === 0) {
              io.info(`当前模型 '${service.getCurrentModel().name}' 不支持调整思考强度（显示为默认）。`);
              return;
            }
            const arg = rawArgs.trim().toLowerCase();
            if (arg !== "") {
              const mapped: ThinkingLevel | undefined =
                arg === "on" || arg === "enable" || arg === "enabled" || arg === "开启"
                  ? "enabled"
                  : arg === "off" || arg === "disable" || arg === "disabled" || arg === "关闭"
                    ? "disabled"
                    : arg === "default" || arg === "默认"
                      ? undefined
                      : arg === "低"
                        ? "low"
                        : arg === "中"
                          ? "medium"
                          : arg === "高"
                            ? "high"
                            : arg === "最高"
                              ? "max"
                              : (arg as ThinkingLevel);
              if (
                arg !== "default" &&
                arg !== "默认" &&
                (!mapped || !activeEntry.thinkingLevels?.includes(mapped))
              ) {
                const allowedLabels = [
                  "默认",
                  ...(activeEntry.thinkingLevels ?? []).map((level) => formatThinkingOptionLabel(level))
                ].join(" / ");
                io.warn(`无效档位 '${rawArgs.trim()}'，可选: ${allowedLabels}`);
                return;
              }
              try {
                const switched = service.setThinkingLevel!(mapped);
                io.info(
                  `已设置思考强度为 '${formatThinkingOptionLabel(switched.provider.thinkingLevel)}'。`
                );
              } catch (err: unknown) {
                io.error(err instanceof Error ? err.message : String(err));
              }
              return;
            }
            if (dialog) {
              dialog.openModal(buildThinkingModalSpec(service, activeEntry, dialog, io, false));
              return;
            }
            io.info(
              `当前思考强度: ${formatThinkingOptionLabel(service.getCurrentModel().thinkingLevel)}（用法: /thinking 默认|开启|关闭|low|medium|high|max）`
            );
          }
        })
      );
    }
  });
}
