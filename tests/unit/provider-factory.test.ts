/**
 * LinCode - 统一协议 Provider 工厂测试（厂商差异统一为 thinkingStyle/extraBody）
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getBuiltinProvider } from "../../src/model/builtin-providers.ts";
import { createProtocolProvider } from "../../src/model/provider-factory.ts";

function captureFetch(captured: {
  url?: string | undefined;
  body?: Record<string, unknown> | undefined;
  headers?: Record<string, string> | undefined;
}, reply: Record<string, unknown> = {
  choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }]
}): typeof fetch {
  return async (input, init) => {
    captured.url = typeof input === "string" ? input : input.toString();
    captured.body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    captured.headers = init?.headers as Record<string, string> | undefined;
    return new Response(JSON.stringify(reply), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };
}

describe("统一协议 Provider 工厂", () => {
  it("GLM/Xfyun toggle 风格：enabled/disabled 透传 thinking，并抑制思考时的 temperature", async () => {
    const glm = getBuiltinProvider("glm");
    assert.ok(glm);
    const captured: { url?: string | undefined; body?: Record<string, unknown> | undefined } = {};
    const provider = createProtocolProvider(
      { ...glm, temperature: 0.6 },
      { id: "glm-4.5" },
      "zhipu-key",
      "enabled",
      captureFetch(captured)
    );
    const res = await provider.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(captured.url, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
    assert.deepEqual(captured.body?.["thinking"], { type: "enabled" });
    assert.equal("temperature" in (captured.body ?? {}), false);
    assert.equal(res.content, "ok");

    const disabledCaptured: { body?: Record<string, unknown> | undefined } = {};
    const disabled = createProtocolProvider(
      { ...glm, temperature: 0.6 },
      { id: "glm-4.5" },
      "zhipu-key",
      "disabled",
      captureFetch(disabledCaptured)
    );
    await disabled.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(disabledCaptured.body?.["thinking"], { type: "disabled" });
    assert.equal(disabledCaptured.body?.["temperature"], 0.6);
  });

  it("讯飞星辰使用统一 openai-completions 配置与 toggle 思考风格", async () => {
    const xfyun = getBuiltinProvider("xfyun");
    assert.ok(xfyun);
    const captured: { url?: string | undefined; body?: Record<string, unknown> | undefined } = {};
    const provider = createProtocolProvider(
      xfyun,
      xfyun.models.find((model) => model.id === "spark-x2.6-4b") ?? { id: "spark-x2.6-4b" },
      "xfyun-key",
      "enabled",
      captureFetch(captured, {
        choices: [{ message: { role: "assistant", content: "讯飞星辰回答" }, finish_reason: "stop" }]
      })
    );
    const res = await provider.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(captured.url, "https://maas-api.cn-huabei-1.xf-yun.com/v2/chat/completions");
    assert.equal(captured.body?.["model"], "spark-x2.6-4b");
    assert.equal(res.content, "讯飞星辰回答");
  });

  it("百炼 deepseek-effort 风格：推理档位透传 reasoning_effort 且开启 thinking", async () => {
    const bailian = getBuiltinProvider("bailian");
    assert.ok(bailian);
    const captured: { url?: string | undefined; body?: Record<string, unknown> | undefined } = {};
    const provider = createProtocolProvider(
      bailian,
      { id: "deepseek-v4-pro" },
      "bailian-key",
      "high",
      captureFetch(captured)
    );
    await provider.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(captured.url, "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    assert.deepEqual(captured.body?.["thinking"], { type: "enabled" });
    assert.equal(captured.body?.["reasoning_effort"], "high");
    await provider.complete({ messages: [], reasoningEffort: "low" });
    assert.equal(captured.body?.["reasoning_effort"], "low");
    await provider.complete({ messages: [] });
    assert.equal(captured.body?.["reasoning_effort"], "high");
  });

  it("Anthropic Messages 协议由统一工厂构造并保留自定义请求头", async () => {
    const anthropic = getBuiltinProvider("anthropic");
    assert.ok(anthropic);
    const captured: {
      url?: string | undefined;
      headers?: Record<string, string> | undefined;
      body?: Record<string, unknown> | undefined;
    } = {};
    const provider = createProtocolProvider(
      { ...anthropic, extraHeaders: { "X-Custom": "1" } },
      { id: "claude-sonnet-5-5" },
      "sk-ant-test-key",
      undefined,
      captureFetch(captured, {
        content: [{ type: "text", text: "anthropic ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 3, output_tokens: 2 }
      })
    );
    const res = await provider.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(captured.url, "https://api.anthropic.com/v1/messages");
    assert.equal(captured.headers?.["x-api-key"], "sk-ant-test-key");
    assert.equal(captured.headers?.["X-Custom"], "1");
    assert.equal(captured.body?.["model"], "claude-sonnet-5-5");
    assert.equal(res.content, "anthropic ok");
  });

  it("google-generative-ai 对话协议暂不支持时给出明确错误", () => {
    const base = getBuiltinProvider("openai");
    assert.ok(base);
    assert.throws(
      () =>
        createProtocolProvider(
          { ...base, id: "gemini-proxy", api: "google-generative-ai" },
          { id: "gemini-2.5-pro" },
          "key"
        ),
      /google-generative-ai/
    );
  });
});
