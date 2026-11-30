/**
 * LinCode - 模型 HTTP / SSE 共享传输与错误脱敏辅助
 *
 * 供 OpenAI 兼容、Anthropic Messages 等协议适配器共同复用，
 * 避免重复请求构造、取消/超时信号组合、HTTP 错误脱敏与 SSE 逐行读取逻辑。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function buildReasoningExtraBody(options: {
  thinking?: "enabled" | "disabled" | undefined;
  temperature?: number | undefined;
}): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  if (options.thinking === "enabled" || options.thinking === "disabled") {
    extra["thinking"] = { type: options.thinking };
  }
  if (typeof options.temperature === "number" && Number.isFinite(options.temperature)) {
    extra["temperature"] = options.temperature;
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

export function mapHttpError(status: number, providerLabel: string, apiKeyEnvName: string): string {
  if (status === 401 || status === 403) {
    return `认证失败 (HTTP ${status}): 请检查环境变量 ${apiKeyEnvName} 是否有效`;
  }
  if (status === 429) {
    return "请求频率超限或额度不足 (HTTP 429): 请稍后重试";
  }
  if (status >= 500 && status <= 599) {
    return `${providerLabel} 服务端异常 (HTTP ${status}): 请稍后重试`;
  }
  return `模型请求失败 (HTTP ${status})`;
}

export interface SendJsonPostOptions {
  url: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  providerLabel: string;
  apiKeyEnvName: string;
  fetchImpl: typeof fetch;
}

export async function sendJsonPost(
  options: SendJsonPostOptions
): Promise<{ response: Response; timeoutSignal: AbortSignal }> {
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await options.fetchImpl(options.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...options.headers
      },
      body: JSON.stringify(options.payload),
      signal: combinedSignal
    });
  } catch (err: unknown) {
    if (timeoutSignal.aborted) {
      throw new Error(`${options.providerLabel} 请求超时 (${options.timeoutMs}ms)`);
    }
    if (options.signal?.aborted) {
      throw new Error(`${options.providerLabel} 请求已被用户取消`);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`网络请求失败: ${msg}`);
  }

  if (!response.ok) {
    throw new Error(mapHttpError(response.status, options.providerLabel, options.apiKeyEnvName));
  }

  return { response, timeoutSignal };
}

export async function* readSseLines(
  body: ReadableStream<Uint8Array>,
  options: {
    timeoutSignal: AbortSignal;
    signal?: AbortSignal | undefined;
    providerLabel: string;
    timeoutMs: number;
  }
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        yield line;
        newlineIdx = buffer.indexOf("\n");
      }
    }

    if (buffer.trim().length > 0) {
      yield buffer;
    }
  } catch (err: unknown) {
    if (options.timeoutSignal.aborted) {
      throw new Error(`${options.providerLabel} 请求超时 (${options.timeoutMs}ms)`);
    }
    if (options.signal?.aborted) {
      throw new Error(`${options.providerLabel} 请求已被用户取消`);
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}
