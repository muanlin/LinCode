import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import type { PluginDefinition } from "../../src/contracts/plugin.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";
import { BailianProvider, BAILIAN_BASE_URL } from "../../src/model/bailian-provider.ts";
import { DeepSeekProvider } from "../../src/model/deepseek-provider.ts";
import { GlmProvider } from "../../src/model/glm-provider.ts";
import { ModelCatalog } from "../../src/model/model-catalog.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { XfyunProvider } from "../../src/model/xfyun-provider.ts";
import {
  createBailianModelPlugin,
  createDeepSeekModelPlugin,
  createGlmModelPlugin,
  createXfyunModelPlugin
} from "../../src/plugins/model-presets.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { startFromAppConfig, validateAppConfig } from "../../src/bootstrap.ts";

function makeSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    }
  });
}

describe("DeepSeek / GLM / 讯飞星辰官方模型适配器与预设插件", () => {
  it("DeepSeekProvider 支持 deepseek-reasoner 推理内容解析且不透传 temperature", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const reasoner = new DeepSeekProvider({
      apiKey: "sk-ds-test",
      model: "deepseek-reasoner",
      temperature: 0.7,
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "先推导一步",
                  content: "最终答案"
                },
                finish_reason: "stop"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await reasoner.complete({ messages: [{ role: "user", content: "1+1?" }] });
    assert.equal(capturedUrl, "https://api.deepseek.com/chat/completions");
    assert.equal("temperature" in capturedBody, false);
    assert.equal(res.reasoningContent, "先推导一步");
    assert.equal(res.content, "最终答案");

    // 流式模式下同步累积 delta.reasoning_content 与 delta.content
    const sse = [
      'data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n"
    ];
    const streamProvider = new DeepSeekProvider({
      apiKey: "sk-ds-test",
      model: "deepseek-reasoner",
      fetchImpl: async () =>
        new Response(makeSseStream(sse), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of streamProvider.completeStream({
      messages: [{ role: "user", content: "test" }]
    })) {
      finalEvent = ev;
    }
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.reasoningContent, "思考中");
      assert.equal(finalEvent.response.content, "答案");
    }
  });

  it("GlmProvider 默认对接智谱 v4 接口并正确注入 thinking 与 temperature", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const glm = new GlmProvider({
      apiKey: "zhipu-test-key",
      model: "glm-4.5",
      thinking: "enabled",
      temperature: 0.6,
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "GLM思考链",
                  content: "GLM回答"
                },
                finish_reason: "stop"
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await glm.complete({ messages: [{ role: "user", content: "hello" }] });
    assert.equal(capturedUrl, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
    assert.equal(capturedBody["model"], "glm-4.5");
    assert.deepEqual(capturedBody["thinking"], { type: "enabled" });
    assert.equal(capturedBody["temperature"], 0.6);
    assert.equal(res.reasoningContent, "GLM思考链");
    assert.equal(res.content, "GLM回答");
  });

  it("XfyunProvider 默认对接讯飞星辰 v2 接口与 spark-x2.6-4b", async () => {
    let capturedUrl = "";
    let capturedBody: Record<string, unknown> = {};

    const xfyun = new XfyunProvider({
      apiKey: "xfyun-test-key",
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "讯飞星辰回答" }, finish_reason: "stop" }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await xfyun.complete({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(capturedUrl, "https://maas-api.cn-huabei-1.xf-yun.com/v2/chat/completions");
    assert.equal(capturedBody["model"], "spark-x2.6-4b");
    assert.equal(res.content, "讯飞星辰回答");
  });

  it("BailianProvider 复用 OpenAI HTTP/SSE 协议的图片、工具续接、思考与流式参数", async () => {
    let capturedBody: Record<string, unknown> = {};
    let capturedUrl = "";
    const provider = new BailianProvider({
      apiKey: "bailian-test-key",
      thinking: "enabled",
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: "",
                reasoning_content: "已分析图片和工具结果",
                tool_calls: [{
                  id: "bailian-call",
                  type: "function",
                  function: { name: "inspect_board", arguments: '{"layer":"top"}' }
                }]
              },
              finish_reason: "tool_calls"
            }]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const result = await provider.complete({
      maxTokens: 321,
      messages: [
        {
          role: "user",
          content: "检查图片",
          parts: [{
            type: "image",
            source: { type: "base64", mediaType: "image/png", data: "aGVsbG8=" }
          }]
        },
        {
          role: "assistant",
          content: "",
          reasoningContent: "前一轮推理",
          toolCalls: [{ id: "prior-call", name: "inspect_board", rawArguments: '{"layer":"top"}' }]
        },
        { role: "tool", toolCallId: "prior-call", content: "检查完成" }
      ],
      tools: [{
        name: "inspect_board",
        description: "检查线路板",
        parameters: { type: "object", properties: { layer: { type: "string" } } }
      }]
    });

    assert.equal(capturedUrl, `${BAILIAN_BASE_URL}/chat/completions`);
    assert.equal(capturedBody["model"], "deepseek-v4-pro");
    assert.equal(capturedBody["max_tokens"], 321);
    assert.equal(capturedBody["stream"], false);
    assert.deepEqual(capturedBody["thinking"], { type: "enabled" });
    const messages = capturedBody["messages"] as Array<Record<string, unknown>>;
    assert.ok(JSON.stringify(messages).includes("image_url"));
    assert.ok(JSON.stringify(messages).includes("reasoning_content"));
    assert.ok(JSON.stringify(capturedBody["tools"]).includes("inspect_board"));
    assert.equal(result.reasoningContent, "已分析图片和工具结果");
    assert.equal(result.toolCalls?.[0]?.id, "bailian-call");

    const streamProvider = new BailianProvider({
      apiKey: "bailian-test-key",
      fetchImpl: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(makeSseStream([
          'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"回答"}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"stream-call","function":{"name":"inspect_board","arguments":"{}"}}]}}]}\n\n',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
          "data: [DONE]\n\n"
        ]), { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of streamProvider.completeStream({
      messages: [{ role: "user", content: "检查" }],
      maxTokens: 777
    })) {
      events.push(event);
    }
    assert.equal(capturedBody["stream"], true);
    assert.equal(capturedBody["max_tokens"], 777);
    assert.ok(events.some((event) => event.type === "reasoning_delta" && event.delta === "思考"));
    assert.ok(events.some((event) => event.type === "text_delta" && event.delta === "回答"));
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
      assert.equal(done.response.toolCalls?.[0]?.id, "stream-call");
    }
  });

  it("百炼短名与完整 ID 均路由到百炼，插件可读取共享用户凭证", async () => {
    const catalog = new ModelCatalog(new MockModelProvider(["ok"]), {
      env: { DASHSCOPE_API_KEY: "shared-bailian-key" },
      credentialsPath: false
    });
    const shortName = catalog.switchModel("deepseek-v4-pro");
    const fullId = catalog.switchModel("bailian/deepseek-v4-pro");
    assert.equal(shortName.provider.name, "Bailian:deepseek-v4-pro");
    assert.equal(fullId.provider.name, "Bailian:deepseek-v4-pro");

    const originalKey = process.env["DASHSCOPE_API_KEY"];
    const originalPath = process.env["LINCODE_CREDENTIALS_PATH"];
    const tempDir = await mkdtemp(join(tmpdir(), "lincode-bailian-"));
    const credentialsPath = join(tempDir, "credentials.json");
    await writeFile(credentialsPath, JSON.stringify({ DASHSCOPE_API_KEY: "shared-config-key" }), "utf8");
    delete process.env["DASHSCOPE_API_KEY"];
    process.env["LINCODE_CREDENTIALS_PATH"] = credentialsPath;
    try {
      const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      try {
        await runtime.startAll([
          { plugin: createBailianModelPlugin() as PluginDefinition<unknown>, config: {} }
        ]);
        assert.equal(runtime.getService(ModelProviderKey).name, "Bailian:deepseek-v4-pro");
      } finally {
        await runtime.shutdown();
      }
    } finally {
      if (originalKey === undefined) delete process.env["DASHSCOPE_API_KEY"];
      else process.env["DASHSCOPE_API_KEY"] = originalKey;
      if (originalPath === undefined) delete process.env["LINCODE_CREDENTIALS_PATH"];
      else process.env["LINCODE_CREDENTIALS_PATH"] = originalPath;
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("model-deepseek / model-glm / model-xfyun 插件及配置装配正常工作", async () => {
    const saved = {
      DEEPSEEK_API_KEY: process.env["DEEPSEEK_API_KEY"],
      ZHIPU_API_KEY: process.env["ZHIPU_API_KEY"],
      GLM_API_KEY: process.env["GLM_API_KEY"],
      XFYUN_API_KEY: process.env["XFYUN_API_KEY"]
    };

    delete process.env["ZHIPU_API_KEY"];
    process.env["DEEPSEEK_API_KEY"] = "ds-mock-key";
    process.env["GLM_API_KEY"] = "glm-fallback-key";
    process.env["XFYUN_API_KEY"] = "xf-mock-key";

    try {
      const cases = [
        { plugin: createDeepSeekModelPlugin(), config: { model: "deepseek-reasoner" }, expected: "DeepSeek:deepseek-reasoner" },
        { plugin: createGlmModelPlugin(), config: { model: "glm-4.6", thinking: "enabled" }, expected: "GLM:glm-4.6" },
        { plugin: createXfyunModelPlugin(), config: undefined, expected: "XfyunSpark:spark-x2.6-4b" }
      ];

      for (const item of cases) {
        const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
        try {
          await runtime.startAll([
            { plugin: item.plugin as PluginDefinition<unknown>, config: item.config }
          ]);
          assert.equal(runtime.getService(ModelProviderKey).name, item.expected);
        } finally {
          await runtime.shutdown();
        }
      }

      for (const [cfgPath, expectedName] of [
        ["configs/deepseek-tui.json", "DeepSeek:deepseek-flash"],
        ["configs/glm-tui.json", "GLM:glm-5.4"]
      ] as const) {
        const raw = await readFile(resolve(process.cwd(), cfgPath), "utf-8");
        const cfg = validateAppConfig(JSON.parse(raw));
        const rt = await startFromAppConfig(cfg, { includeCli: false, silentLogger: true });
        try {
          assert.equal(rt.getService(ModelProviderKey).name, expectedName);
        } finally {
          await rt.shutdown();
        }
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });
});
