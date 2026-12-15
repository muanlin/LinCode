import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_DISCOVERY_MAX_BYTES,
  buildModelsListingUrl,
  discoverAvailableModels,
  filterDiscoveredModels,
  parseGeminiModels,
  parseOpenAiOrAnthropicModels,
  readBoundedJson,
  validateProbeApiKey
} from "../../src/model/model-discovery.ts";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) }
  });
}

describe("模型探测引擎 (model-discovery)", () => {
  it("规范化多协议 /models 端点 URL，并拒绝非 HTTP(S) 协议", () => {
    assert.equal(
      buildModelsListingUrl("https://api.example.com/v1/", "openai-completions"),
      "https://api.example.com/v1/models"
    );
    assert.equal(
      buildModelsListingUrl("https://api.anthropic.com/", "anthropic-messages"),
      "https://api.anthropic.com/v1/models?limit=1000"
    );
    assert.equal(
      buildModelsListingUrl("https://api.anthropic.com/v1/", "anthropic-messages"),
      "https://api.anthropic.com/v1/models?limit=1000"
    );
    assert.equal(
      buildModelsListingUrl("https://generativelanguage.googleapis.com/v1beta", "google-generative-ai"),
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"
    );
    assert.throws(() => buildModelsListingUrl("file:///etc/passwd", "openai-completions"), /http/);
    assert.throws(() => buildModelsListingUrl("ftp://example.com", "openai-completions"), /http/);
  });

  it("API Key 校验：去首尾空白，拒绝控制字符与非 ASCII 字符", () => {
    assert.equal(validateProbeApiKey("  sk-abc123  "), "sk-abc123");
    assert.equal(validateProbeApiKey(""), "");
    assert.throws(() => validateProbeApiKey("sk-abc\n123"), /控制字符|ASCII/);
    assert.throws(() => validateProbeApiKey("sk-abc\u0000"), /控制字符|ASCII/);
    assert.throws(() => validateProbeApiKey("sk-密钥"), /控制字符|ASCII/);
  });

  it("解析 OpenAI data[] 与兼容网关 models{} 两种结构", () => {
    const fromData = parseOpenAiOrAnthropicModels({
      data: [
        {
          id: "gpt-4.1",
          display_name: "GPT 4.1",
          context_length: 1_000_000,
          max_output_tokens: 32_768,
          owned_by: "openai"
        },
        {
          id: "gateway-model",
          limit: { context: 128_000, output: 16_384 },
          top_provider: { max_completion_tokens: 8_192 }
        }
      ]
    });
    assert.equal(fromData.length, 2);
    assert.equal(fromData[0]?.id, "gpt-4.1");
    assert.equal(fromData[0]?.name, "GPT 4.1");
    assert.equal(fromData[0]?.contextWindow, 1_000_000);
    assert.equal(fromData[0]?.maxOutputTokens, 32_768);
    assert.equal(fromData[0]?.ownedBy, "openai");
    assert.equal(fromData[1]?.contextWindow, 128_000);
    assert.equal(fromData[1]?.maxOutputTokens, 16_384);

    const fromObject = parseOpenAiOrAnthropicModels({
      models: {
        "qwen3-coder-plus": {
          displayName: "Qwen3 Coder Plus",
          max_input_tokens: 262_144,
          max_tokens: 65_536
        }
      }
    });
    assert.deepEqual(fromObject, [
      {
        id: "qwen3-coder-plus",
        name: "Qwen3 Coder Plus",
        contextWindow: 262_144,
        maxOutputTokens: 65_536
      }
    ]);

    // 同 id 去重并补齐缺失容量
    const deduped = parseOpenAiOrAnthropicModels({
      data: [
        { id: "dup" },
        { id: "dup", contextWindow: 4096, maxOutputTokens: 1024 }
      ]
    });
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0]?.contextWindow, 4096);
  });

  it("解析 Gemini models[]：跳过 embedding 模型、剥离 models/ 前缀并提取容量", () => {
    const models = parseGeminiModels({
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          inputTokenLimit: 1_048_576,
          outputTokenLimit: 65_536,
          supportedGenerationMethods: ["generateContent"]
        },
        {
          name: "models/text-embedding-004",
          displayName: "Embedding",
          supportedGenerationMethods: ["embedContent"]
        }
      ]
    });
    assert.equal(models.length, 1);
    assert.equal(models[0]?.id, "gemini-2.5-pro");
    assert.equal(models[0]?.name, "Gemini 2.5 Pro");
    assert.equal(models[0]?.contextWindow, 1_048_576);
    assert.equal(models[0]?.maxOutputTokens, 65_536);
  });

  it("discoverAvailableModels 支持 OpenAI / Anthropic / Gemini 请求头与解析", async () => {
    let lastUrl = "";
    let lastHeaders: Record<string, string> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      lastUrl = typeof input === "string" ? input : input.toString();
      lastHeaders = init?.headers as Record<string, string>;
      if (lastUrl.includes("googleapis")) {
        return jsonResponse({
          models: [
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini Flash",
              supportedGenerationMethods: ["generateContent"],
              inputTokenLimit: 1_000_000,
              outputTokenLimit: 8_192
            }
          ]
        });
      }
      return jsonResponse({
        data: [{ id: "model-a", display_name: "Model A" }],
        models: { "model-b": { display_name: "Model B" } }
      });
    };

    const openai = await discoverAvailableModels(
      { baseUrl: "https://api.example.com/v1", api: "openai-completions", apiKey: "openai-key" },
      { fetchImpl }
    );
    assert.equal(lastUrl, "https://api.example.com/v1/models");
    assert.equal(lastHeaders["Authorization"], "Bearer openai-key");
    assert.deepEqual(openai.map((model) => model.id), ["model-a", "model-b"]);

    await discoverAvailableModels(
      { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", apiKey: "anthropic-key" },
      { fetchImpl }
    );
    assert.equal(lastUrl, "https://api.anthropic.com/v1/models?limit=1000");
    assert.equal(lastHeaders["x-api-key"], "anthropic-key");
    assert.equal(lastHeaders["anthropic-version"], "2023-06-01");

    const gemini = await discoverAvailableModels(
      {
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        api: "google-generative-ai",
        apiKey: "gemini-key"
      },
      { fetchImpl }
    );
    assert.equal(lastUrl, "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000");
    assert.equal(lastHeaders["x-goog-api-key"], "gemini-key");
    assert.equal(gemini[0]?.id, "gemini-2.5-flash");
  });

  it("通过 providerId 复用已保存配置与凭证，且请求级 baseUrl/apiKey 优先", async () => {
    const provider = {
      id: "my-gateway",
      displayName: "Gateway",
      api: "openai-completions" as const,
      baseUrl: "https://saved.example.com/v1",
      apiKeyEnv: "MY_GATEWAY_KEY",
      extraHeaders: { "X-Extra": "1" },
      models: []
    };
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl: typeof fetch = async (input, init) => {
      capturedUrl = typeof input === "string" ? input : input.toString();
      capturedHeaders = init?.headers as Record<string, string>;
      return jsonResponse({ data: [{ id: "saved-model" }] });
    };
    const models = await discoverAvailableModels(
      { providerId: "my-gateway" },
      {
        fetchImpl,
        resolveProvider: (id) => (id === provider.id ? provider : undefined),
        resolveApiKey: () => "saved-key"
      }
    );
    assert.equal(capturedUrl, "https://saved.example.com/v1/models");
    assert.equal(capturedHeaders["Authorization"], "Bearer saved-key");
    assert.equal(capturedHeaders["X-Extra"], "1");
    assert.equal(models[0]?.id, "saved-model");

    await discoverAvailableModels(
      { providerId: "my-gateway", baseUrl: "https://override.example.com", apiKey: "request-key" },
      {
        fetchImpl,
        resolveProvider: (id) => (id === provider.id ? provider : undefined),
        resolveApiKey: () => "saved-key"
      }
    );
    assert.equal(capturedUrl, "https://override.example.com/models");
    assert.equal(capturedHeaders["Authorization"], "Bearer request-key");
  });

  it("401/403 给出清晰提示且不泄露密钥", async () => {
    const secret = "sk-super-secret-value";
    for (const status of [401, 403]) {
      await assert.rejects(
        () =>
          discoverAvailableModels(
            { baseUrl: "https://api.example.com", apiKey: secret },
            { fetchImpl: async () => new Response("denied", { status }) }
          ),
        (err: Error) => {
          assert.match(err.message, new RegExp(`认证失败 \\(HTTP ${status}\\)`));
          assert.equal(err.message.includes(secret), false);
          return true;
        }
      );
    }
  });

  it("响应体超过 4 MiB 上限时拒绝：content-length 与流式累计两条路径", async () => {
    assert.equal(DEFAULT_DISCOVERY_MAX_BYTES, 4 * 1024 * 1024);

    const oversizedHeader = new Response('{"data":[]}', {
      status: 200,
      headers: { "content-length": String(DEFAULT_DISCOVERY_MAX_BYTES + 1), "Content-Type": "application/json" }
    });
    await assert.rejects(() => readBoundedJson(oversizedHeader), /超过/);

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"data":[{"id":"' + "x".repeat(200) + '"}]}'));
        controller.close();
      }
    });
    const response = new Response(stream, { status: 200 });
    await assert.rejects(() => readBoundedJson(response, 64), /超过/);
  });

  it("AbortSignal 取消及时生效，超时给出明确错误", async () => {
    const fetchImpl: typeof fetch = async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(
      () =>
        discoverAvailableModels(
          { baseUrl: "https://api.example.com", signal: controller.signal },
          { fetchImpl, timeoutMs: 5_000 }
        ),
      /已取消/
    );

    await assert.rejects(
      () =>
        discoverAvailableModels(
          { baseUrl: "https://api.example.com" },
          { fetchImpl, timeoutMs: 10 }
        ),
      /超时/
    );
  });

  it("请求进行中取消会中止流式响应读取", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"data":['));
      }
    });
    const fetchImpl: typeof fetch = async () => new Response(stream, { status: 200 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    await assert.rejects(
      () =>
        discoverAvailableModels(
          { baseUrl: "https://api.example.com", signal: controller.signal },
          { fetchImpl, timeoutMs: 5_000 }
        ),
      /已取消/
    );
  });

  it("filterDiscoveredModels：空查询返回全部，多词匹配 id/name 并按命中质量排序", () => {
    const models = [
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      { id: "deepseek-flash", name: "DeepSeek Flash" },
      { id: "qwen3-coder-plus", name: "Qwen3 Coder Plus" },
      { id: "my-deepseek-proxy", name: "Proxy for DeepSeek" }
    ];
    assert.equal(filterDiscoveredModels(models, "").length, 4);
    assert.equal(filterDiscoveredModels(models, "   ").length, 4);

    const matched = filterDiscoveredModels(models, "deepseek pro");
    assert.deepEqual(
      matched.map((model) => model.id),
      ["deepseek-v4-pro", "my-deepseek-proxy"]
    );

    const exactFirst = filterDiscoveredModels(
      [
        { id: "some-flash", name: "Flash Model" },
        { id: "flash", name: "Flash" }
      ],
      "flash"
    );
    assert.equal(exactFirst[0]?.id, "flash");
  });
});