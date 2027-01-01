import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import {
  AnthropicMessagesProvider,
  serializeAnthropicRequestBody
} from "../../src/model/anthropic-provider.ts";
import { createProtocolProvider } from "../../src/model/provider-factory.ts";
import { getBuiltinProvider } from "../../src/model/builtin-providers.ts";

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

describe("AnthropicMessagesProvider 协议适配器与插件", () => {
  it("缺少 API Key 时应拒绝初始化且不泄露环境细节", () => {
    assert.throws(
      () =>
        new AnthropicMessagesProvider({
          apiKey: "   ",
          model: "claude-sonnet-4-20250514",
          apiKeyEnvName: "ANTHROPIC_API_KEY"
        }),
      /ANTHROPIC_API_KEY/
    );
  });

  it("serializeAnthropicRequestBody 提取 system 并合并相邻 tool 结果", () => {
    const body = serializeAnthropicRequestBody([
      { role: "system", content: "系统指令 A" },
      { role: "system", content: "系统指令 B" },
      { role: "user", content: "读取两个文件" },
      {
        role: "assistant",
        content: "好的",
        toolCalls: [
          { id: "tu_1", name: "read_file", rawArguments: '{"path":"a.ts"}' },
          { id: "tu_2", name: "read_file", rawArguments: '{"path":"b.ts"}' }
        ]
      },
      { role: "tool", toolCallId: "tu_1", content: "content-a" },
      { role: "tool", toolCallId: "tu_2", content: "content-b" }
    ]);

    assert.equal(body.system, "系统指令 A\n\n系统指令 B");
    assert.equal(body.messages.length, 3);
    assert.equal(body.messages[0]?.role, "user");
    assert.equal(body.messages[1]?.role, "assistant");
    assert.ok(Array.isArray(body.messages[1]?.content));
    assert.equal(body.messages[2]?.role, "user");
    assert.ok(Array.isArray(body.messages[2]?.content));
    assert.equal(body.messages[2]?.content.length, 2);
  });

  it("complete() 正确发送请求头与解析 text + tool_use 响应", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-secret-123",
      baseUrl: "https://gateway.example.com/v1",
      model: "claude-sonnet-4-20250514",
      anthropicVersion: "2023-06-01",
      fetchImpl: async (input, init) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "我来查一下。" },
              {
                type: "tool_use",
                id: "toolu_01",
                name: "calculator",
                input: { expression: "2+3" }
              }
            ],
            usage: { input_tokens: 40, output_tokens: 18 }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await provider.complete({
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "算 2+3" }
      ],
      tools: [
        {
          name: "calculator",
          description: "计算器",
          parameters: { type: "object", properties: { expression: { type: "string" } } }
        }
      ]
    });

    assert.equal(capturedUrl, "https://gateway.example.com/v1/messages");
    assert.equal(capturedHeaders["x-api-key"], "sk-ant-secret-123");
    assert.equal(capturedHeaders["anthropic-version"], "2023-06-01");
    assert.deepEqual(capturedBody["system"], [
      { type: "text", text: "你是助手", cache_control: { type: "ephemeral" } }
    ]);
    assert.deepEqual(
      (capturedBody["tools"] as Array<Record<string, unknown>>)[0]?.["cache_control"],
      { type: "ephemeral" }
    );
    assert.equal(res.content, "我来查一下。");
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.toolCalls?.length, 1);
    assert.equal(res.toolCalls?.[0]?.name, "calculator");
    assert.equal(res.toolCalls?.[0]?.rawArguments, '{"expression":"2+3"}');
    assert.deepEqual(res.usage, { promptTokens: 40, completionTokens: 18, totalTokens: 58 });
  });

  it("completeStream() 解析 SSE 文本增量、tool_use partial_json 与 usage", async () => {
    const sseChunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":22,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"正在"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"读取"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_99","name":"read_file","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"README.md\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":14}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];

    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    const deltas: string[] = [];
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "读 README" }]
    })) {
      if (ev.type === "text_delta") {
        deltas.push(ev.delta);
      } else {
        finalEvent = ev;
      }
    }

    assert.deepEqual(deltas, ["正在", "读取"]);
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.content, "正在读取");
      assert.equal(finalEvent.response.finishReason, "tool_calls");
      assert.equal(finalEvent.response.toolCalls?.[0]?.id, "toolu_99");
      assert.equal(finalEvent.response.toolCalls?.[0]?.rawArguments, '{"path":"README.md"}');
      assert.deepEqual(finalEvent.response.usage, {
        promptTokens: 22,
        completionTokens: 14,
        totalTokens: 36
      });
    }
  });

  it("HTTP 401/429 报错脱敏不泄露密钥，并执行 maxCalls 限制", async () => {
    const secret = "sk-ant-very-secret-token";
    const provider = new AnthropicMessagesProvider({
      apiKey: secret,
      apiKeyEnvName: "ANTHROPIC_API_KEY",
      model: "claude-sonnet-4-20250514",
      maxCalls: 1,
      fetchImpl: async () => new Response("invalid", { status: 401 })
    });

    await assert.rejects(
      () => provider.complete({ messages: [{ role: "user", content: "hi" }] }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /ANTHROPIC_API_KEY/);
        assert.equal(msg.includes(secret), false);
        return true;
      }
    );

    await assert.rejects(
      () => provider.complete({ messages: [{ role: "user", content: "hi again" }] }),
      /最大调用次数限制/
    );
  });

  it("默认启用 Anthropic 3 断点 cache_control，支持 ephemeral <system-reminder> 与缓存用量解析", async () => {
    let capturedBody: Record<string, unknown> = {};
    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-cache-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "msg_cache",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "ok" }],
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 20,
              output_tokens: 5
            }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });

    const res = await provider.complete({
      messages: [
        { role: "system", content: "静态系统指令" },
        { role: "user", content: "你好" },
        { role: "system", content: "动态进度提示", ephemeral: true }
      ]
    });

    assert.deepEqual(capturedBody["system"], [
      { type: "text", text: "静态系统指令", cache_control: { type: "ephemeral" } }
    ]);
    const wireMsgs = capturedBody["messages"] as Array<{
      role: string;
      content: Array<{ type: string; text?: string; cache_control?: unknown }>;
    }>;
    assert.equal(wireMsgs.length, 1);
    assert.equal(wireMsgs[0]?.content[0]?.text, "你好");
    assert.deepEqual(wireMsgs[0]?.content[0]?.cache_control, { type: "ephemeral" });
    assert.match(wireMsgs[0]?.content[1]?.text ?? "", /<system-reminder>\n动态进度提示\n<\/system-reminder>/);
    assert.equal(wireMsgs[0]?.content[1]?.cache_control, undefined);
    assert.deepEqual(res.usage, {
      promptTokens: 130,
      completionTokens: 5,
      totalTokens: 135,
      cachedPromptTokens: 100,
      cacheCreationTokens: 20
    });

    // 关闭 Prompt Cache 时退回纯字符串 system
    let disabledBody: Record<string, unknown> = {};
    const disabledProvider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-cache-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async (_input, init) => {
        disabledBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            id: "msg_nocache",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "ok" }],
            usage: { input_tokens: 10, output_tokens: 2 }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    });
    await disabledProvider.complete({
      enablePromptCache: false,
      messages: [{ role: "system", content: "纯字符串" }, { role: "user", content: "hi" }]
    });
    assert.equal(disabledBody["system"], "纯字符串");
  });

  it("completeStream() 解析 cache_read_input_tokens 与 cache_creation_input_tokens", async () => {
    const sseChunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":80,"cache_creation_input_tokens":15,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":6}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];
    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "hi" }]
    })) {
      if (ev.type === "done") finalEvent = ev;
    }
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.deepEqual(finalEvent.response.usage, {
        promptTokens: 100,
        completionTokens: 6,
        totalTokens: 106,
        cachedPromptTokens: 80,
        cacheCreationTokens: 15
      });
    }
  });

  it("统一协议工厂可装配 Anthropic Messages 提供商", () => {
    const provider = getBuiltinProvider("anthropic");
    assert.ok(provider);
    const built = createProtocolProvider(
      provider,
      { id: "claude-sonnet-4-20250514" },
      "sk-ant-mock-env-key"
    );
    assert.equal(built.name, "Anthropic:claude-sonnet-4-20250514");
  });

  it("reasoningEffort 透传 Extended Thinking 并流式解析 thinking_delta", async () => {
    let sentBody: Record<string, unknown> = {};
    const provider = new AnthropicMessagesProvider({
      apiKey: "sk-ant-test",
      model: "claude-sonnet-4-20250514",
      fetchImpl: async (_input, init) => {
        sentBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          makeSseStream([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"done"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n'
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
    });

    const events: ModelStreamEvent[] = [];
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "think" }],
      reasoningEffort: "high"
    })) {
      events.push(ev);
    }
    assert.deepEqual(sentBody["thinking"], { type: "enabled", budget_tokens: 8192 });
    assert.ok(Number(sentBody["max_tokens"]) > 8192);
    assert.ok(events.some((e) => e.type === "reasoning_delta" && e.delta === "step 1"));
    const done = events.find((e) => e.type === "done");
    assert.equal(done?.type === "done" ? done.response.reasoningContent : undefined, "step 1");
  });
});
