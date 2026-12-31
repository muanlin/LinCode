import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelStreamEvent } from "../../src/contracts/model.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { OpenAICompatibleProvider } from "../../src/model/openai-compatible-provider.ts";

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

async function collectEvents(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe("Streaming ModelProvider", () => {
  it("百炼工具续接遇空 400 或拒绝流式参数，仅切换一次传输方式，保留历史、预算和用量", async () => {
    for (const body of ["", JSON.stringify({ error: { param: "stream_options", message: "not supported" } })]) {
      const requests: Record<string, unknown>[] = [];
      const model = new OpenAICompatibleProvider({
        providerLabel: "DashScope", apiKey: "test", baseUrl: "https://dashscope.aliyuncs.com/v1", model: "test", maxCalls: 2,
        fetchImpl: async (_, init) => {
          requests.push(JSON.parse(String(init?.body)));
          if (requests.length === 1) return new Response(body, { status: 400 });
          return Response.json({ choices: [{ finish_reason: "stop", message: { content: "已接续" } }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
        }
      });
      const events = await collectEvents(model.completeStream({ messages: [
        { role: "user", content: "核实" },
        { role: "assistant", content: "", toolCalls: [{ id: "c", name: "lookup", rawArguments: "{}" }] },
        { role: "tool", toolCallId: "c", content: "已查询" }
      ] }));
      assert.deepEqual(requests.map(r => r["stream"]), [true, false]);
      const { stream_options, ...stream } = requests[0]!;
      assert.deepEqual(requests[1], { ...stream, stream: false });
      const done = events.at(-1);
      assert.ok(done?.type === "done");
      assert.equal(done.response.usage?.totalTokens, 12);
      assert.equal(done.response.content, "已接续");
      assert.equal(model.callsUsed, 2);
      await assert.rejects(model.complete({ messages: [] }), /调用次数限制/);
    }
  });

  it("百炼工具续接取消后不再发请求，连续空 400 最多尝试一次非流式", async () => {
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      const model = new OpenAICompatibleProvider({
        providerLabel: "test", apiKey: "test", baseUrl: "https://dashscope.aliyuncs.com/v1", model: "test",
        fetchImpl: async () => {
          if (cancel) controller.abort();
          return new Response(null, { status: 400 });
        }
      });
      await assert.rejects(collectEvents(model.completeStream({
        signal: controller.signal, messages: [{ role: "tool", toolCallId: "c", content: "ok" }]
      })), /HTTP 400/);
      assert.equal(model.callsUsed, cancel ? 1 : 2);
    }
  });

  it("明确的内容、上下文、工具或未知拒绝不降级，错误正文和非标准请求编号不回显", async () => {
    for (const [code, pattern] of [
      ["DataInspectionFailed", /内容审核/], ["context_length_exceeded", /上下文超出/],
      ["tool_call_id", /工具调用记录/], ["unknown", /HTTP 400/]
    ] as const) {
      const model = new OpenAICompatibleProvider({
        providerLabel: "test", apiKey: "test", baseUrl: "https://dashscope.aliyuncs.com/v1", model: "test",
        fetchImpl: async () => Response.json({ code, message: "private-prompt", request_id: "private-key" }, { status: 400 })
      });
      await assert.rejects(collectEvents(model.completeStream({ messages: [{ role: "tool", toolCallId: "c", content: "ok" }] })),
        (error: Error) => pattern.test(error.message) && !error.message.includes("private"));
      assert.equal(model.callsUsed, 1);
    }
  });

  it("百炼流式请求显式索取最终用量，空 choices 用量帧仍保留", async () => {
    const model = new OpenAICompatibleProvider({
      providerLabel: "DashScope", apiKey: "test", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "test",
      fetchImpl: async (_, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)).stream_options, { include_usage: true });
        return new Response(makeSseStream([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n',
          "data: [DONE]\n\n"
        ]));
      }
    });
    const done = (await collectEvents(model.completeStream({ messages: [] }))).at(-1);
    assert.ok(done?.type === "done");
    assert.equal(done.response.usage?.totalTokens, 12);
  });
  it("正常请求保留供应商上报的缓存命中数，非法计数保持未知", async () => {
    for (const [fields, expected] of [
      [{ prompt_tokens_details: { cached_tokens: 0 } }, 0],
      [{ prompt_cache_hit_tokens: 7 }, 7],
      [{ prompt_tokens_details: { cached_tokens: 11 } }, undefined],
      [{ prompt_cache_hit_tokens: 0.2 }, undefined],
      [{}, undefined]
    ] as const) {
      const provider = new OpenAICompatibleProvider({
        providerLabel: "Test", apiKey: "test", baseUrl: "https://api.example.com/v1", model: "test",
        fetchImpl: async () => Response.json({
          choices: [{ finish_reason: "stop", message: { content: "完成" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, ...fields }
        })
      });
      const result = await provider.complete({ messages: [{ role: "user", content: "审核" }] });
      assert.equal(result.usage?.cachedPromptTokens, expected);
    }
  });
  it("持续到达的数据刷新空闲期限，停止发送的数据触发超时", async () => {
    const request = { messages: [{ role: "user" as const, content: "hi" }] };
    const options = {
      providerLabel: "Stream", apiKey: "test", baseUrl: "https://api.example.com/v1",
      model: "test-model", timeoutMs: 150
    };
    let count = 0;
    const encoder = new TextEncoder();
    const active = new OpenAICompatibleProvider({
      ...options,
      fetchImpl: async () => new Response(new ReadableStream({
        async pull(controller) {
          await delay(30);
          if (count++ < 7) {
            controller.enqueue(encoder.encode(": heartbeat\n\n"));
          } else {
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
            controller.close();
          }
        }
      }))
    });
    assert.deepEqual(await collectEvents(active.completeStream(request)), [
      { type: "text_delta", delta: "OK" },
      { type: "done", response: { content: "OK", finishReason: "stop" } }
    ]);

    const stalled = new OpenAICompatibleProvider({
      ...options, timeoutMs: 30,
      fetchImpl: async () => new Response(new ReadableStream({ start() {} }))
    });
    await assert.rejects(collectEvents(stalled.completeStream(request)), /流式响应空闲超时/);
  });

  it("MockModelProvider.completeStream 逐块输出 text_delta 并以 done 结束", async () => {
    const provider = new MockModelProvider([
      {
        content: "你好，流式输出测试！",
        reasoningContent: "先确认问题，再组织回答。",
        finishReason: "stop"
      }
    ]);
    const events: ModelStreamEvent[] = [];

    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "hi" }]
    })) {
      events.push(ev);
    }

    const deltas = events
      .filter((e): e is Extract<ModelStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta);
    const reasoningDeltas = events
      .filter(
        (e): e is Extract<ModelStreamEvent, { type: "reasoning_delta" }> =>
          e.type === "reasoning_delta"
      )
      .map((e) => e.delta);
    assert.ok(deltas.length >= 2);
    assert.equal(deltas.join(""), "你好，流式输出测试！");
    assert.ok(reasoningDeltas.length >= 2);
    assert.equal(reasoningDeltas.join(""), "先确认问题，再组织回答。");

    const last = events.at(-1);
    assert.equal(last?.type, "done");
    if (last?.type === "done") {
      assert.equal(last.response.content, "你好，流式输出测试！");
      assert.equal(last.response.finishReason, "stop");
    }
  });

  it("OpenAICompatibleProvider.completeStream 解析 SSE 增量文本与 usage", async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"先分析"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"问题","content":"你好"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"content":"，世界"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n"
    ];

    const provider = new OpenAICompatibleProvider({
      providerLabel: "TestOpenAI",
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    const deltas: string[] = [];
    const reasoningDeltas: string[] = [];
    let finalEvent: ModelStreamEvent | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "hello" }]
    })) {
      if (ev.type === "text_delta") {
        deltas.push(ev.delta);
      } else if (ev.type === "reasoning_delta") {
        reasoningDeltas.push(ev.delta);
      } else {
        finalEvent = ev;
      }
    }

    assert.deepEqual(deltas, ["你好", "，世界"]);
    assert.deepEqual(reasoningDeltas, ["先分析", "问题"]);
    assert.equal(finalEvent?.type, "done");
    if (finalEvent?.type === "done") {
      assert.equal(finalEvent.response.content, "你好，世界");
      assert.equal(finalEvent.response.reasoningContent, "先分析问题");
      assert.equal(finalEvent.response.finishReason, "stop");
      assert.deepEqual(finalEvent.response.usage, {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15
      });
    }
  });

  it("OpenAICompatibleProvider.completeStream 支持分片到达的 tool_calls 聚合", async () => {
    const sseChunks = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"calc","arguments":"{\\"expr"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ulator","arguments":"\\":\\"1+1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n"
    ];

    const provider = new OpenAICompatibleProvider({
      providerLabel: "TestOpenAI",
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      fetchImpl: async () =>
        new Response(makeSseStream(sseChunks), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        })
    });

    let doneResponse: Extract<ModelStreamEvent, { type: "done" }>["response"] | undefined;
    for await (const ev of provider.completeStream({
      messages: [{ role: "user", content: "1+1?" }]
    })) {
      if (ev.type === "done") {
        doneResponse = ev.response;
      }
    }

    assert.equal(doneResponse?.finishReason, "tool_calls");
    assert.deepEqual(doneResponse?.toolCalls, [
      {
        id: "call_1",
        name: "calculator",
        rawArguments: '{"expr":"1+1"}'
      }
    ]);
  });

  it("OpenAICompatibleProvider 在多步工具调用中回传 reasoning_content", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const provider = new OpenAICompatibleProvider({
      providerLabel: "TestOpenAI",
      apiKey: "sk-test-key",
      baseUrl: "https://api.example.com/v1",
      model: "test-model",
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
        return new Response(makeSseStream(['data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" }
        });
      }
    });

    for await (const _ev of provider.completeStream({
      messages: [
        { role: "user", content: "1+1?" },
        {
          role: "assistant",
          content: "",
          reasoningContent: "先调用计算器。",
          toolCalls: [{ id: "call_1", name: "calculator", rawArguments: '{"expr":"1+1"}' }]
        },
        { role: "tool", toolCallId: "call_1", content: "2" },
        { role: "assistant", content: "上一轮纯文本", reasoningContent: "不应回传" }
      ]
    })) {
      // 消费流以触发请求
    }

    const messages = capturedBody?.["messages"] as Array<Record<string, unknown>>;
    const assistantWithTools = messages.find((m) => m["role"] === "assistant" && m["tool_calls"]);
    assert.equal(assistantWithTools?.["reasoning_content"], "先调用计算器。");
    const plainAssistant = messages.find((m) => m["role"] === "assistant" && !m["tool_calls"]);
    assert.equal(plainAssistant?.["reasoning_content"], undefined);
  });
});
