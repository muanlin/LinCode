/**
 * LinCode Web API - 模型与提供商管理路由 (/api/models*)
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { ModelApiProtocol } from "../contracts/model.ts";
import { isModelApiProtocol } from "../model/model-discovery.ts";
import { normalizeModelProviderConfig, resolveModelsConfigPath } from "../model/model-store.ts";
import { resolveCredentialsPath } from "../model/user-credentials.ts";
import type { WebApiDeps } from "./api-router.ts";
import { asRecord, isThinkingLevel, requireService, sendJson } from "./http-helpers.ts";
import { HttpError, readJsonBody } from "./security.ts";

export async function handleModelsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  deps: WebApiDeps,
  assertIdle: () => void
): Promise<boolean> {
  if (!pathname.startsWith("/api/models")) {
    return false;
  }

  if (method === "GET" && pathname === "/api/models") {
    const switcher = deps.modelSwitcher;
    const current = switcher?.getCurrentModel();
    const presets = (switcher?.listEntries() ?? []).map((entry) => {
      const primaryEnv = entry.envNames[0];
      const maskedKey = primaryEnv ? switcher?.getMaskedApiKey?.(primaryEnv) : undefined;
      return {
        ...entry,
        ...(maskedKey ? { maskedKey } : {})
      };
    });
    const activeEntry = presets.find((e) => e.active);
    sendJson(res, 200, {
      current: current
        ? {
            name: current.name,
            configured: Boolean(activeEntry?.configured),
            presetId: activeEntry?.id ?? null,
            providerId: activeEntry?.providerKind ?? null,
            modelId: activeEntry?.model ?? null,
            thinkingLevel: current.thinkingLevel ?? null,
            supportedThinkingLevels: activeEntry?.configured ? (activeEntry.thinkingLevels ?? []) : []
          }
        : null,
      presets
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/models/providers") {
    const switcher = requireService(deps.modelSwitcher, "模型管理");
    sendJson(res, 200, {
      providers: switcher.listProviders(),
      active: switcher.getActiveSelection?.() ?? null,
      configFiles: {
        modelsPath: resolveModelsConfigPath() ?? null,
        credentialsPath: resolveCredentialsPath() ?? null
      }
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/models/providers") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const rawConfig = body["provider"] !== undefined ? asRecord(body["provider"]) : body;
    const clearApiKey = body["clearApiKey"] === true;
    const rawApiKey = body["apiKey"];
    if (rawApiKey !== undefined && typeof rawApiKey !== "string") {
      throw new HttpError(400, "apiKey 必须是字符串");
    }
    let apiKey: string | null | undefined;
    if (clearApiKey) {
      apiKey = null;
    } else if (typeof rawApiKey === "string" && rawApiKey.trim() !== "") {
      apiKey = rawApiKey.trim();
    }
    let providerConfig;
    try {
      providerConfig = normalizeModelProviderConfig(rawConfig);
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "提供商配置非法");
    }
    const switcher = requireService(deps.modelSwitcher, "模型管理");
    try {
      const summary = switcher.upsertProvider(providerConfig, apiKey);
      sendJson(res, 200, { provider: summary });
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "保存提供商失败");
    }
    return true;
  }

  if (method === "DELETE" && pathname.startsWith("/api/models/providers/")) {
    const rawId = decodeURIComponent(pathname.slice("/api/models/providers/".length));
    if (!/^[a-z][a-z0-9-]*$/.test(rawId)) {
      throw new HttpError(400, "非法的提供商 id");
    }
    assertIdle();
    const switcher = requireService(deps.modelSwitcher, "模型管理");
    const changed = switcher.deleteProvider(rawId);
    const provider = switcher.listProviders().find((item) => item.id === rawId) ?? null;
    sendJson(res, 200, { deleted: changed, provider });
    return true;
  }

  if (method === "POST" && pathname === "/api/models/discover") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const providerId =
      typeof body["providerId"] === "string" && body["providerId"].trim() !== ""
        ? body["providerId"].trim()
        : undefined;
    const baseUrl =
      typeof body["baseUrl"] === "string" && body["baseUrl"].trim() !== ""
        ? body["baseUrl"].trim()
        : undefined;
    if (!providerId && !baseUrl) {
      throw new HttpError(400, "providerId 与 baseUrl 至少提供一个");
    }
    const apiRaw = body["api"];
    if (apiRaw !== undefined && !isModelApiProtocol(apiRaw)) {
      throw new HttpError(400, "api 仅支持 openai-completions | anthropic-messages | google-generative-ai");
    }
    const apiKeyRaw = body["apiKey"];
    if (apiKeyRaw !== undefined && typeof apiKeyRaw !== "string") {
      throw new HttpError(400, "apiKey 必须是字符串");
    }
    let headers: Record<string, string> | undefined;
    if (body["headers"] !== undefined) {
      const headersRecord = asRecord(body["headers"]);
      headers = {};
      for (const [key, value] of Object.entries(headersRecord)) {
        if (typeof value !== "string") {
          throw new HttpError(400, `headers['${key}'] 必须是字符串`);
        }
        headers[key] = value;
      }
    }
    const switcher = requireService(deps.modelSwitcher, "模型管理");
    try {
      const models = await switcher.discoverModels({
        ...(providerId !== undefined ? { providerId } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(apiRaw !== undefined ? { api: apiRaw as ModelApiProtocol } : {}),
        ...(typeof apiKeyRaw === "string" ? { apiKey: apiKeyRaw } : {}),
        ...(headers !== undefined ? { headers } : {})
      });
      sendJson(res, 200, { models, total: models.length });
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "模型探测失败");
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/models/switch") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const presetId = body["presetId"];
    if (typeof presetId !== "string" || presetId.trim() === "") {
      throw new HttpError(400, "presetId 必须是非空字符串");
    }
    assertIdle();
    const switcher = requireService(deps.modelSwitcher, "模型切换");
    try {
      const result = switcher.switchModel(presetId);
      sendJson(res, 200, {
        switched: true,
        current: {
          name: result.provider.name,
          thinkingLevel: result.provider.thinkingLevel ?? null,
          entry: result.entry
        }
      });
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "模型切换失败");
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/models/key") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const envName = body["envName"];
    const apiKey = body["apiKey"];
    if (typeof envName !== "string" || envName.trim() === "") {
      throw new HttpError(400, "envName 必须是非空字符串");
    }
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new HttpError(400, "apiKey 必须是非空字符串");
    }
    const switcher = requireService(deps.modelSwitcher, "模型切换");
    const allowedEnvNames = new Set<string>([
      ...switcher.listEntries().flatMap((e) => e.envNames),
      ...switcher
        .listProviders()
        .flatMap((p) => [p.apiKeyEnv, ...(p.fallbackApiKeyEnvs ?? [])])
        .filter((name): name is string => typeof name === "string" && name.trim() !== "")
    ]);
    if (!allowedEnvNames.has(envName)) {
      throw new HttpError(400, `未知或不允许配置的环境变量 '${envName}'`);
    }
    const setKey = requireService(switcher.setApiKey?.bind(switcher), "API Key 配置");
    try {
      const result = setKey(envName, apiKey.trim());
      sendJson(res, 200, {
        updatedEnvName: result.updatedEnvName,
        reloadedActive: result.reloadedActive,
        maskedKey: switcher.getMaskedApiKey?.(result.updatedEnvName) ?? null
      });
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "API Key 配置失败");
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/models/thinking") {
    const body = asRecord(await readJsonBody(req, deps.maxBodyBytes));
    const rawLevel = body["level"];
    if (rawLevel !== undefined && rawLevel !== null && !isThinkingLevel(rawLevel)) {
      throw new HttpError(400, "level 仅支持 null | enabled | disabled | low | medium | high | max");
    }
    assertIdle();
    const switcher = requireService(deps.modelSwitcher, "模型切换");
    const active = switcher.listEntries().find((e) => e.active);
    if (!active) {
      throw new HttpError(400, "当前未找到活跃模型预设");
    }
    try {
      const resSwitch = switcher.switchModel(active.id, rawLevel ?? null);
      sendJson(res, 200, {
        thinkingLevel: resSwitch.provider.thinkingLevel ?? null,
        current: { name: resSwitch.provider.name }
      });
    } catch (err: unknown) {
      throw new HttpError(400, err instanceof Error ? err.message : "思考强度切换失败");
    }
    return true;
  }

  return false;
}
