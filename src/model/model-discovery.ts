/**
 * LinCode - 模型可用性探测引擎（对齐 DeepSeek Harness discovery.ts）
 *
 * 支持 OpenAI 兼容 / Anthropic Messages / Google Generative AI 三种协议的
 * `/models` 列表探测，内置 4 MiB 响应体上限、15 秒超时、AbortSignal 取消、
 * API Key 字符校验与多格式响应解析。
 */

import type {
  DiscoveredModelInfo,
  ModelApiProtocol,
  ModelDiscoveryRequest,
  ModelProviderConfig
} from "../contracts/model.ts";

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 15_000;
export const DEFAULT_DISCOVERY_MAX_BYTES = 4 * 1024 * 1024;

export interface DiscoverModelsOptions {
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  maxBytes?: number | undefined;
  /** 根据 providerId 提供已保存的提供商配置 */
  resolveProvider?: ((providerId: string) => ModelProviderConfig | undefined) | undefined;
  /** 根据提供商配置解析已保存/环境变量 API Key */
  resolveApiKey?: ((provider: ModelProviderConfig) => string | undefined) | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asPositiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function readNestedNumber(record: Record<string, unknown>, path: readonly string[]): number | undefined {
  let current: unknown = record;
  for (const key of path) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[key];
  }
  return asPositiveNumber(current);
}

/** 校验并规范化探测用 API Key（拒绝控制字符与非 ByteString 字符） */
export function validateProbeApiKey(raw: string): string {
  const clean = raw.trim();
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f || code > 0xff) {
      throw new Error("API Key 含有非法控制字符或非 ASCII 字符，请检查是否粘贴了多余内容");
    }
  }
  return clean;
}

/** 根据协议构造 `/models` 列表端点 URL，拒绝非 HTTP(S) 协议 */
export function buildModelsListingUrl(baseUrl: string, api: ModelApiProtocol): string {
  const raw = baseUrl.trim();
  if (raw === "") {
    throw new Error("缺少 baseUrl");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`baseUrl 不是合法 URL: '${raw}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`baseUrl 仅支持 http:// 或 https:// 协议，拒绝 '${parsed.protocol}'`);
  }
  const clean = raw.replace(/\/+$/, "");
  switch (api) {
    case "anthropic-messages": {
      const root = clean.endsWith("/v1") ? clean.slice(0, -3) : clean;
      return `${root}/v1/models?limit=1000`;
    }
    case "google-generative-ai":
      return `${clean}/models?pageSize=1000`;
    case "openai-completions":
    default:
      return `${clean}/models`;
  }
}

/** 校验协议字符串 */
export function isModelApiProtocol(value: unknown): value is ModelApiProtocol {
  return (
    value === "openai-completions" ||
    value === "anthropic-messages" ||
    value === "google-generative-ai"
  );
}

/** 流式读取响应体并限制最大字节数；优先检查 content-length，超限立即取消 */
export async function readBoundedJson(
  response: Response,
  maxBytes: number = DEFAULT_DISCOVERY_MAX_BYTES,
  signal?: AbortSignal
): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`模型列表响应体超过 ${maxBytes} 字节上限，已拒绝`);
  }
  if (!response.body) {
    throw new Error("模型列表响应体为空");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = (): void => {
    void reader.cancel(new Error("模型探测已取消")).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        throw new Error("模型探测已取消");
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`模型列表响应体超过 ${maxBytes} 字节上限，已拒绝`);
        }
        chunks.push(value);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) {
    throw new Error("模型探测已取消");
  }
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("模型列表响应不是合法的 JSON");
  }
}

function extractModelId(record: Record<string, unknown>, fallbackKey?: string): string | undefined {
  for (const candidate of [record["id"], record["name"], record["model"], fallbackKey]) {
    if (typeof candidate === "string" && candidate.trim() !== "") {
      return candidate.trim();
    }
  }
  return undefined;
}

function extractStandardModel(record: Record<string, unknown>, fallbackKey?: string): DiscoveredModelInfo | undefined {
  const id = extractModelId(record, fallbackKey);
  if (!id) {
    return undefined;
  }
  const displayCandidates = [record["display_name"], record["displayName"], record["name"]];
  const name =
    typeof displayCandidates.find((value) => typeof value === "string" && value.trim() !== "") === "string"
      ? String(displayCandidates.find((value) => typeof value === "string" && value.trim() !== "")).trim()
      : id;
  const contextWindow =
    asPositiveNumber(record["contextWindow"]) ??
    asPositiveNumber(record["context_window"]) ??
    asPositiveNumber(record["context_length"]) ??
    asPositiveNumber(record["max_input_tokens"]) ??
    readNestedNumber(record, ["limit", "context"]);
  const maxOutputTokens =
    asPositiveNumber(record["maxOutputTokens"]) ??
    asPositiveNumber(record["max_output_tokens"]) ??
    asPositiveNumber(record["max_tokens"]) ??
    asPositiveNumber(record["max_completion_tokens"]) ??
    readNestedNumber(record, ["limit", "output"]) ??
    readNestedNumber(record, ["top_provider", "max_completion_tokens"]);
  const ownedBy =
    typeof record["owned_by"] === "string" && record["owned_by"].trim() !== ""
      ? record["owned_by"].trim()
      : undefined;
  return {
    id,
    name: name || id,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(ownedBy !== undefined ? { ownedBy } : {})
  };
}

function dedupeModels(models: readonly DiscoveredModelInfo[]): DiscoveredModelInfo[] {
  const byId = new Map<string, DiscoveredModelInfo>();
  for (const item of models) {
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, { ...item });
      continue;
    }
    byId.set(item.id, {
      ...existing,
      name: existing.name === existing.id && item.name !== item.id ? item.name : existing.name,
      ...(existing.contextWindow === undefined && item.contextWindow !== undefined
        ? { contextWindow: item.contextWindow }
        : {}),
      ...(existing.maxOutputTokens === undefined && item.maxOutputTokens !== undefined
        ? { maxOutputTokens: item.maxOutputTokens }
        : {}),
      ...(existing.ownedBy === undefined && item.ownedBy !== undefined ? { ownedBy: item.ownedBy } : {})
    });
  }
  return Array.from(byId.values());
}

/** 解析 OpenAI `{ data: [] }` / 兼容网关 `{ models: {} }` / Anthropic `{ data: [] }` */
export function parseOpenAiOrAnthropicModels(body: unknown): DiscoveredModelInfo[] {
  if (!isRecord(body)) {
    return [];
  }
  const out: DiscoveredModelInfo[] = [];
  const data = body["data"];
  if (Array.isArray(data)) {
    for (const item of data) {
      if (isRecord(item)) {
        const parsed = extractStandardModel(item);
        if (parsed) out.push(parsed);
      } else if (typeof item === "string" && item.trim() !== "") {
        out.push({ id: item.trim(), name: item.trim() });
      }
    }
  }
  const models = body["models"];
  if (Array.isArray(models)) {
    for (const item of models) {
      if (isRecord(item)) {
        const parsed = extractStandardModel(item);
        if (parsed) out.push(parsed);
      } else if (typeof item === "string" && item.trim() !== "") {
        out.push({ id: item.trim(), name: item.trim() });
      }
    }
  } else if (isRecord(models)) {
    for (const [id, value] of Object.entries(models)) {
      if (isRecord(value)) {
        const parsed = extractStandardModel(value, id);
        if (parsed) out.push(parsed);
      } else if (value === true || typeof value === "string") {
        out.push({ id, name: typeof value === "string" && value.trim() !== "" ? value.trim() : id });
      }
    }
  }
  return dedupeModels(out);
}

/** 解析 Gemini `{ models: [{ name, displayName, inputTokenLimit, outputTokenLimit }] }` */
export function parseGeminiModels(body: unknown): DiscoveredModelInfo[] {
  if (!isRecord(body)) {
    return [];
  }
  const rawModels = body["models"];
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const out: DiscoveredModelInfo[] = [];
  for (const item of rawModels) {
    if (!isRecord(item)) continue;
    const methods = item["supportedGenerationMethods"];
    if (Array.isArray(methods) && !methods.includes("generateContent")) {
      continue;
    }
    const rawName = typeof item["name"] === "string" ? item["name"].trim() : "";
    if (rawName === "") continue;
    const id = rawName.replace(/^models\//, "");
    if (id === "") continue;
    const display =
      typeof item["displayName"] === "string" && item["displayName"].trim() !== ""
        ? item["displayName"].trim()
        : id;
    const contextWindow = asPositiveNumber(item["inputTokenLimit"]);
    const maxOutputTokens = asPositiveNumber(item["outputTokenLimit"]);
    out.push({
      id,
      name: display,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {})
    });
  }
  return dedupeModels(out);
}

/** 实时探测提供商可用模型列表 */
export async function discoverAvailableModels(
  request: ModelDiscoveryRequest,
  options: DiscoverModelsOptions = {}
): Promise<DiscoveredModelInfo[]> {
  const provider =
    request.providerId !== undefined && request.providerId.trim() !== ""
      ? options.resolveProvider?.(request.providerId.trim())
      : undefined;
  if (request.providerId && !provider && !request.baseUrl) {
    throw new Error(`未找到提供商 '${request.providerId}'`);
  }
  const baseUrl = request.baseUrl?.trim() || provider?.baseUrl || "";
  if (baseUrl === "") {
    throw new Error("缺少 baseUrl（请填写提供商地址或先保存提供商配置）");
  }
  const api: ModelApiProtocol = request.api ?? provider?.api ?? "openai-completions";
  if (!isModelApiProtocol(api)) {
    throw new Error(`不支持的模型 API 协议 '${String(api)}'`);
  }
  const url = buildModelsListingUrl(baseUrl, api);

  const rawKey =
    request.apiKey !== undefined
      ? request.apiKey
      : provider
        ? options.resolveApiKey?.(provider) ?? ""
        : "";
  const apiKey = validateProbeApiKey(rawKey);

  const headers: Record<string, string> = {
    ...(provider?.extraHeaders ?? {}),
    ...(request.headers ?? {})
  };
  if (api === "anthropic-messages") {
    if (apiKey !== "") headers["x-api-key"] = apiKey;
    if (headers["anthropic-version"] === undefined) {
      headers["anthropic-version"] = "2023-06-01";
    }
  } else if (api === "google-generative-ai") {
    if (apiKey !== "") headers["x-goog-api-key"] = apiKey;
  } else if (apiKey !== "") {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_DISCOVERY_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = request.signal
    ? AbortSignal.any([request.signal, timeoutSignal])
    : timeoutSignal;

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, { method: "GET", headers, signal: combinedSignal });
  } catch (err: unknown) {
    if (request.signal?.aborted) {
      throw new Error("模型探测已取消");
    }
    if (timeoutSignal.aborted) {
      throw new Error(`模型探测请求超时 (${timeoutMs}ms)`);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`无法连接模型服务: ${message}`);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new Error(`认证失败 (HTTP ${response.status})：请检查 API Key 是否有效`);
    }
    if (response.status === 404) {
      throw new Error(`未找到模型列表端点 (HTTP 404)：${url}`);
    }
    throw new Error(`模型探测失败 (HTTP ${response.status})`);
  }

  const body = await readBoundedJson(
    response,
    options.maxBytes ?? DEFAULT_DISCOVERY_MAX_BYTES,
    combinedSignal
  );
  return api === "google-generative-ai"
    ? parseGeminiModels(body)
    : parseOpenAiOrAnthropicModels(body);
}

function scoreField(text: string, token: string): number | undefined {
  const lower = text.toLowerCase();
  if (lower === token) return 0;
  if (lower.startsWith(token)) return 1;
  if (lower.includes(token)) return 2;
  return undefined;
}

/**
 * 过滤已探测模型：空查询返回全部；非空查询按空格分词全部命中 id/name，
 * 排序优先级：完整命中 > 前缀命中 > 子串命中。
 */
export function filterDiscoveredModels(
  models: readonly DiscoveredModelInfo[],
  query: string
): DiscoveredModelInfo[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [...models];
  }
  const ranked: Array<{ model: DiscoveredModelInfo; score: number; index: number }> = [];
  models.forEach((model, index) => {
    let total = 0;
    for (const token of tokens) {
      const idScore = scoreField(model.id, token);
      const nameScore = scoreField(model.name, token);
      const best = idScore === undefined ? nameScore : nameScore === undefined ? idScore : Math.min(idScore, nameScore);
      if (best === undefined) {
        return;
      }
      total += best;
    }
    ranked.push({ model, score: total, index });
  });
  ranked.sort((a, b) => a.score - b.score || a.index - b.index);
  return ranked.map((item) => item.model);
}