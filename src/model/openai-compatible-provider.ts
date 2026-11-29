/**
 * LinCode - OpenAI 兼容协议通用 HTTP 模型适配器
 *
 * 适用于支持 `/chat/completions` 协议的平台（如 DeepSeek、讯飞星辰 MaaS 等）。
 * 统一负责请求构造（含 tools/tool_calls）、取消与超时组合、HTTP 错误脱敏映射与响应校验。
 */

import type {
  ChatMessage,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelUsage
} from "../contracts/model.ts";
import type { ToolCall } from "../contracts/tool.ts";

export interface OpenAICompatibleOptions {
  providerLabel: string;
  apiKey: string;
  baseUrl: string;
  model: string;
  apiKeyEnvName?: string | undefined;
  timeoutMs?: number | undefined;
  defaultMaxTokens?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_TOKENS = 1024;
const DEFAULT_MAX_CALLS = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseUsage(raw: unknown): ModelUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const promptTokens = raw["prompt_tokens"];
  const completionTokens = raw["completion_tokens"];
  const totalTokens = raw["total_tokens"];
  if (
    typeof promptTokens === "number" &&
    typeof completionTokens === "number" &&
    typeof totalTokens === "number"
  ) {
    return { promptTokens, completionTokens, totalTokens };
  }
  return undefined;
}

function mapFinishReason(reason: unknown): ModelResponse["finishReason"] {
  if (reason === "stop" || reason === "length" || reason === "tool_calls") {
    return reason;
  }
  return "unknown";
}

function mapHttpError(status: number, providerLabel: string, apiKeyEnvName: string): string {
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

function serializeMessage(msg: ChatMessage): Record<string, unknown> {
  if (msg.role === "tool") {
    return {
      role: "tool",
      tool_call_id: msg.toolCallId ?? "",
      content: msg.content
    };
  }
  if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
    return {
      role: "assistant",
      content: msg.content || null,
      tool_calls: msg.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments: tc.rawArguments
        }
      }))
    };
  }
  return {
    role: msg.role,
    content: msg.content
  };
}

function parseToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const calls: ToolCall[] = [];
  for (const item of raw) {
    if (!isRecord(item) || !isRecord(item["function"])) {
      throw new Error("模型响应中的 tool_calls 项格式异常");
    }
    const id = item["id"];
    const name = item["function"]["name"];
    const args = item["function"]["arguments"];
    if (typeof id !== "string" || typeof name !== "string" || typeof args !== "string") {
      throw new Error("模型响应中的 tool_calls 缺少 id / name / arguments");
    }
    calls.push({ id, name, rawArguments: args });
  }
  return calls;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly name: string;
  private readonly providerLabel: string;
  private readonly apiKey: string;
  private readonly apiKeyEnvName: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly defaultMaxTokens: number;
  private readonly maxCalls: number;
  private readonly fetchImpl: typeof fetch;
  private callCount = 0;

  constructor(options: OpenAICompatibleOptions) {
    const trimmedKey = options.apiKey.trim();
    this.apiKeyEnvName = options.apiKeyEnvName ?? "API_KEY";
    if (trimmedKey === "") {
      throw new Error(`缺少 ${this.apiKeyEnvName}，无法初始化 ${options.providerLabel}`);
    }

    this.providerLabel = options.providerLabel;
    this.apiKey = trimmedKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.model = options.model;
    this.name = `${options.providerLabel}:${this.model}`;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxTokens = options.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
    this.maxCalls = options.maxCalls ?? DEFAULT_MAX_CALLS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get callsUsed(): number {
    return this.callCount;
  }

  private async sendRequest(
    request: ModelRequest,
    stream: boolean
  ): Promise<{ response: Response; timeoutSignal: AbortSignal }> {
    if (request.signal?.aborted) {
      throw new Error("请求在发送前已取消");
    }
    if (this.callCount >= this.maxCalls) {
      throw new Error(`已达到单次会话最大调用次数限制 (${this.maxCalls} 次)`);
    }

    this.callCount += 1;

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;

    const maxTokens = request.maxTokens ?? this.defaultMaxTokens;
    const url = `${this.baseUrl}/chat/completions`;

    const payload: Record<string, unknown> = {
      model: this.model,
      messages: request.messages.map(serializeMessage),
      max_tokens: maxTokens,
      stream
    };

    if (request.tools && request.tools.length > 0) {
      payload["tools"] = request.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters
        }
      }));
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify(payload),
        signal: combinedSignal
      });
    } catch (err: unknown) {
      if (timeoutSignal.aborted) {
        throw new Error(`${this.providerLabel} 请求超时 (${this.timeoutMs}ms)`);
      }
      if (request.signal?.aborted) {
        throw new Error(`${this.providerLabel} 请求已被用户取消`);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`网络请求失败: ${msg}`);
    }

    if (!response.ok) {
      throw new Error(mapHttpError(response.status, this.providerLabel, this.apiKeyEnvName));
    }

    return { response, timeoutSignal };
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const { response } = await this.sendRequest(request, false);

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error(`${this.providerLabel} 响应不是合法的 JSON`);
    }

    if (!isRecord(parsed) || !Array.isArray(parsed["choices"]) || parsed["choices"].length === 0) {
      throw new Error(`${this.providerLabel} 响应缺少 choices 字段`);
    }

    const firstChoice: unknown = parsed["choices"][0];
    if (!isRecord(firstChoice) || !isRecord(firstChoice["message"])) {
      throw new Error(`${this.providerLabel} 响应格式异常: 缺少 message`);
    }

    const rawContent = firstChoice["message"]["content"];
    const toolCalls = parseToolCalls(firstChoice["message"]["tool_calls"]);
    const content = typeof rawContent === "string" ? rawContent : "";

    if (typeof rawContent !== "string" && (!toolCalls || toolCalls.length === 0)) {
      throw new Error(`${this.providerLabel} 响应格式异常: content 不是字符串`);
    }

    const usage = parseUsage(parsed["usage"]);
    const result: ModelResponse = {
      content,
      finishReason: mapFinishReason(firstChoice["finish_reason"])
    };
    if (toolCalls !== undefined) {
      result.toolCalls = toolCalls;
    }
    if (usage !== undefined) {
      result.usage = usage;
    }

    return result;
  }

  async *completeStream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const { response, timeoutSignal } = await this.sendRequest(request, true);
    if (!response.body) {
      throw new Error(`${this.providerLabel} 流式响应缺少 body`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let content = "";
    let finishReason: ModelResponse["finishReason"] = "unknown";
    let usage: ModelUsage | undefined;
    const toolCallMap = new Map<number, { id: string; name: string; rawArguments: string }>();

    const processLine = function* (rawLine: string): Generator<ModelStreamEvent | "DONE"> {
      const line = rawLine.trim();
      if (line === "" || line.startsWith(":")) {
        return;
      }
      if (!line.startsWith("data:")) {
        return;
      }
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") {
        yield "DONE";
        return;
      }

      let chunk: unknown;
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (!isRecord(chunk)) {
        return;
      }

      const chunkUsage = parseUsage(chunk["usage"]);
      if (chunkUsage) {
        usage = chunkUsage;
      }

      const choices = chunk["choices"];
      if (!Array.isArray(choices) || choices.length === 0) {
        return;
      }
      const firstChoice = choices[0];
      if (!isRecord(firstChoice)) {
        return;
      }
      if (firstChoice["finish_reason"] !== undefined && firstChoice["finish_reason"] !== null) {
        finishReason = mapFinishReason(firstChoice["finish_reason"]);
      }

      const delta = firstChoice["delta"];
      if (!isRecord(delta)) {
        return;
      }

      const deltaContent = delta["content"];
      if (typeof deltaContent === "string" && deltaContent.length > 0) {
        content += deltaContent;
        yield { type: "text_delta", delta: deltaContent };
      }

      const deltaTools = delta["tool_calls"];
      if (Array.isArray(deltaTools)) {
        for (const item of deltaTools) {
          if (!isRecord(item) || typeof item["index"] !== "number") {
            continue;
          }
          const idx = item["index"];
          const entry = toolCallMap.get(idx) ?? { id: "", name: "", rawArguments: "" };
          if (typeof item["id"] === "string") {
            entry.id = item["id"];
          }
          const fn = item["function"];
          if (isRecord(fn)) {
            if (typeof fn["name"] === "string") {
              entry.name += fn["name"];
            }
            if (typeof fn["arguments"] === "string") {
              entry.rawArguments += fn["arguments"];
            }
          }
          toolCallMap.set(idx, entry);
        }
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        let reachedDone = false;
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          for (const ev of processLine(line)) {
            if (ev === "DONE") {
              reachedDone = true;
              break;
            }
            yield ev;
          }
          if (reachedDone) {
            break;
          }
          newlineIdx = buffer.indexOf("\n");
        }
        if (reachedDone) {
          break;
        }
      }

      if (buffer.trim().length > 0) {
        for (const ev of processLine(buffer)) {
          if (ev !== "DONE") {
            yield ev;
          }
        }
      }
    } catch (err: unknown) {
      if (timeoutSignal.aborted) {
        throw new Error(`${this.providerLabel} 请求超时 (${this.timeoutMs}ms)`);
      }
      if (request.signal?.aborted) {
        throw new Error(`${this.providerLabel} 请求已被用户取消`);
      }
      throw err;
    } finally {
      reader.releaseLock();
    }

    const toolCalls =
      toolCallMap.size > 0
        ? [...toolCallMap.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, tc]) => ({
              id: tc.id,
              name: tc.name,
              rawArguments: tc.rawArguments
            }))
        : undefined;

    const finalResponse: ModelResponse = {
      content,
      finishReason
    };
    if (toolCalls !== undefined) {
      finalResponse.toolCalls = toolCalls;
    }
    if (usage !== undefined) {
      finalResponse.usage = usage;
    }

    yield { type: "done", response: finalResponse };
  }
}
