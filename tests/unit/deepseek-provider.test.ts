/**
 * LinCode - DeepSeek 统一协议 Provider 测试
 * 通过 provider-factory + 内置 deepseek 提供商配置验证 HTTP 映射、思考参数、错误处理与预算控制。
 */

import test from "node:test";
import assert from "node:assert/strict";
import type { ModelProvider, ThinkingLevel } from "../../src/contracts/model.ts";
import { getBuiltinProvider } from "../../src/model/builtin-providers.ts";
import { sendJsonPost } from "../../src/model/http-transport.ts";
import { createProtocolProvider } from "../../src/model/provider-factory.ts";

const FAKE_SECRET = "sk-test-secret-do-not-leak";

function createDeepSeek(options: {
  apiKey?: string | undefined;
  model?: string | undefined;
  thinking?: ThinkingLevel | undefined;
  timeoutMs?: number | undefined;
  maxCalls?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
} = {}): ModelProvider {
  const base = getBuiltinProvider("deepseek");
  assert.ok(base);
  const modelId = options.model ?? "deepseek-flash";
  const model = base.models.find((item) => item.id === modelId) ?? { id: modelId };
  return createProtocolProvider(
    {
      ...base,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxCalls !== undefined ? { maxCalls: options.maxCalls } : {})
    },
    model,
    options.apiKey ?? FAKE_SECRET,
    options.thinking,
    options.fetchImpl
  );
}

test("DeepSeek 统一提供商与协议传输边界测试", async (t) => {
  await t.test("缺少 API Key 时应拒绝初始化", () => {
    assert.throws(() => createDeepSeek({ apiKey: "   " }), /DEEPSEEK_API_KEY/);
  });

  await t.test("正常 200 响应：正确解析内容、finishReason 与 usage", async () => {
    let capturedAuthHeader = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      capturedAuthHeader = headers?.["Authorization"] ?? "";
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "你好，这是测试响应" },
              finish_reason: "stop"
            }
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 8,
            total_tokens: 18
          }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const provider = createDeepSeek({ fetchImpl: mockFetch });
    const res = await provider.complete({ messages: [{ role: "user", content: "hi" }] });

    assert.equal(capturedAuthHeader, `Bearer ${FAKE_SECRET}`);
    assert.equal(res.content, "你好，这是测试响应");
    assert.equal(res.finishReason, "stop");
    assert.deepEqual(res.usage, { promptTokens: 10, completionTokens: 8, totalTokens: 18 });
  });

  await t.test("思考模式与档位传入 Chat Completions 请求", async () => {
    for (const level of [undefined, "disabled", "enabled", "low", "high", "max"] as const) {
      const provider = createDeepSeek({
        model: "deepseek-v4-pro",
        thinking: level,
        fetchImpl: async (_url, init) => {
          const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          const expectedThinking =
            level === undefined
              ? undefined
              : { type: level === "disabled" ? "disabled" : "enabled" };
          assert.deepEqual(payload["thinking"], expectedThinking);
          assert.equal(
            payload["reasoning_effort"],
            level === "low" || level === "high" || level === "max" ? level : undefined
          );
          return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
        }
      });
      await provider.complete({ messages: [{ role: "user", content: "hi" }] });
      assert.equal(provider.thinkingLevel, level);
    }
  });

  await t.test("HTTP 401/429/5xx 报错且绝不泄露密钥", async () => {
    for (const [status, expectedPattern] of [
      [401, /认证失败.*401/],
      [429, /频率超限.*429/],
      [503, /服务端异常.*503/]
    ] as const) {
      const provider = createDeepSeek({
        fetchImpl: async () => new Response("unauthorized", { status })
      });

      await assert.rejects(
        () => provider.complete({ messages: [{ role: "user", content: "hi" }] }),
        (err: Error) => {
          assert.match(err.message, expectedPattern);
          assert.equal(err.message.includes(FAKE_SECRET), false);
          return true;
        }
      );
    }
  });

  await t.test("网络异常、超时与调用次数预算限制", async () => {
    const netFailProvider = createDeepSeek({
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      }
    });
    await assert.rejects(
      () => netFailProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /网络请求失败/
    );

    const timeoutProvider = createDeepSeek({
      timeoutMs: 20,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        })
    });
    await assert.rejects(
      () => timeoutProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /超时/
    );

    const budgetProvider = createDeepSeek({
      maxCalls: 1,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
          { status: 200 }
        )
    });
    await budgetProvider.complete({ messages: [{ role: "user", content: "1" }] });
    await assert.rejects(
      () => budgetProvider.complete({ messages: [{ role: "user", content: "2" }] }),
      /最大调用次数限制/
    );
  });

  await t.test("响应结构损坏时抛出受控错误", async () => {
    const badJsonProvider = createDeepSeek({
      fetchImpl: async () => new Response("not-json", { status: 200 })
    });
    await assert.rejects(
      () => badJsonProvider.complete({ messages: [{ role: "user", content: "hi" }] }),
      /不是合法的 JSON/
    );
  });

  await t.test("sendJsonPost 支持 429/503 有限重试与 Retry-After，且 401 绝不重试", async () => {
    let retryCalls = 0;
    const { response } = await sendJsonPost({
      url: "https://example.test/v1/chat/completions",
      headers: {},
      payload: {},
      timeoutMs: 5_000,
      providerLabel: "MockProvider",
      apiKeyEnvName: "MOCK_API_KEY",
      maxRetries: 2,
      baseRetryDelayMs: 5,
      maxRetryDelayMs: 20,
      fetchImpl: async () => {
        retryCalls += 1;
        if (retryCalls === 1) {
          return new Response("rate limit", { status: 429, headers: { "retry-after": "0" } });
        }
        if (retryCalls === 2) {
          return new Response("unavailable", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });
    assert.equal(retryCalls, 3);
    assert.equal(response.status, 200);

    let authCalls = 0;
    await assert.rejects(
      () =>
        sendJsonPost({
          url: "https://example.test/v1/chat/completions",
          headers: {},
          payload: {},
          timeoutMs: 5_000,
          providerLabel: "MockProvider",
          apiKeyEnvName: "MOCK_API_KEY",
          maxRetries: 3,
          baseRetryDelayMs: 5,
          fetchImpl: async () => {
            authCalls += 1;
            return new Response("unauthorized", { status: 401 });
          }
        }),
      /认证失败 \(HTTP 401\)/
    );
    assert.equal(authCalls, 1);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(
      () =>
        sendJsonPost({
          url: "https://example.test/v1/chat/completions",
          headers: {},
          payload: {},
          timeoutMs: 5_000,
          signal: ac.signal,
          providerLabel: "MockProvider",
          apiKeyEnvName: "MOCK_API_KEY",
          maxRetries: 2,
          baseRetryDelayMs: 2_000,
          fetchImpl: async () => new Response("rate limit", { status: 429 })
        }),
      /已被用户取消/
    );
  });
});
