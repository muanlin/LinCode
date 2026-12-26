import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatMessage, ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import {
  AgentInstructionRegistryKey,
  AgentRunnerKey,
  TaskPlanServiceKey
} from "../../src/contracts/services.ts";
import {
  OpenAICompatibleProvider,
  serializeOpenAIMessages
} from "../../src/model/openai-compatible-provider.ts";
import { createAgentInstructionRegistryPlugin } from "../../src/plugins/agent-instructions.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { ModelProviderKey, PolicyServiceKey, ToolRegistryKey } from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";

describe("M1 Prompt Cache 静态/动态分离与协议缓存键", () => {
  it("agent-loop 保持静态 system 前缀跨步不变，并将动态提示标记为 ephemeral 追加到尾部", async () => {
    const requests: ModelRequest[] = [];
    let step = 0;
    const mockModel: ModelProvider = {
      name: "mock-cache",
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      async complete(req: ModelRequest): Promise<ModelResponse> {
        requests.push({
          ...req,
          messages: req.messages.map((m) => ({ ...m }))
        });
        step += 1;
        if (step === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "tc_1", name: "ping_tool", rawArguments: "{}" }]
          };
        }
        return { content: "完成", finishReason: "stop" };
      }
    };

    const runtime = new PluginRuntime(() => ({
      info() {},
      warn() {},
      error() {}
    }));
    try {
      await runtime.startAll([
        {
          plugin: {
            id: "mock-deps",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            provides: [ModelProviderKey, PolicyServiceKey],
            activate(ctx) {
              ctx.provide(ModelProviderKey, mockModel);
              ctx.provide(PolicyServiceKey, {
                evaluate: async () => ({ decision: "allow" })
              });
            }
          }
        },
        {
          plugin: {
            id: "mock-ping-tool",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            requires: [ToolRegistryKey],
            activate(ctx) {
              ctx.get(ToolRegistryKey).register({
                name: "ping_tool",
                description: "测试工具",
                metadata: { readOnly: true },
                parameters: { type: "object", properties: {}, additionalProperties: false },
                execute: async () => "pong"
              });
            }
          }
        },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin() },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentInstructionRegistryPlugin() },
        { plugin: createTaskPlanPlugin() },
        { plugin: createAgentLoopPlugin() }
      ]);

      const instructions = runtime.getService(AgentInstructionRegistryKey);
      instructions.register({
        id: "static-skill-index",
        placement: "static",
        contribute: () => ["STATIC-SKILL-INDEX"]
      });
      let dynamicTick = 0;
      instructions.register({
        id: "dynamic-reminder",
        contribute: () => [`DYNAMIC-REMINDER-${++dynamicTick}`]
      });

      const plan = runtime.getService(TaskPlanServiceKey);
      plan.setPlan("验证缓存", [{ id: "s1", title: "步骤一", status: "in_progress" }]);

      const result = await runtime.getService(AgentRunnerKey).runTurn("开始");
      assert.equal(result.status, "completed");
      assert.equal(requests.length, 2);

      const req1 = requests[0]!;
      const req2 = requests[1]!;
      assert.equal(req1.enablePromptCache, true);
      assert.ok(typeof req1.cacheKey === "string" && req1.cacheKey.length > 0);

      const staticSys1 = req1.messages.filter((m) => m.role === "system" && !m.ephemeral);
      const staticSys2 = req2.messages.filter((m) => m.role === "system" && !m.ephemeral);
      assert.deepEqual(staticSys1, staticSys2);
      assert.ok(staticSys1.some((m) => m.content.includes("STATIC-SKILL-INDEX")));
      assert.ok(!staticSys1.some((m) => m.content.includes("DYNAMIC-REMINDER")));
      assert.ok(!staticSys1.some((m) => m.content.includes("任务检查点")));

      const tail1 = req1.messages.slice(-2);
      assert.ok(tail1.every((m) => m.role === "system" && m.ephemeral === true));
      assert.ok(tail1.some((m) => m.content.includes("DYNAMIC-REMINDER-1")));
      assert.ok(tail1.some((m) => m.content.includes("任务检查点")));

      const tail2 = req2.messages.slice(-2);
      assert.ok(tail2.every((m) => m.role === "system" && m.ephemeral === true));
      assert.ok(tail2.some((m) => m.content.includes("DYNAMIC-REMINDER-2")));
    } finally {
      await runtime.shutdown();
    }
  });

  it("serializeOpenAIMessages 将 ephemeral 系统消息折叠进末尾 user/tool 消息而不发出尾随 system", () => {
    const msgs: ChatMessage[] = [
      { role: "system", content: "STATIC" },
      { role: "user", content: "hello" },
      { role: "system", content: "EPHEMERAL-1", ephemeral: true },
      { role: "system", content: "EPHEMERAL-2", ephemeral: true }
    ];
    const wire = serializeOpenAIMessages(msgs);
    assert.equal(wire.length, 2);
    assert.equal(wire[0]?.["role"], "system");
    assert.equal(wire[0]?.["content"], "STATIC");
    assert.equal(wire[1]?.["role"], "user");
    assert.equal(
      wire[1]?.["content"],
      "hello\n\n<system-reminder>\nEPHEMERAL-1\n\nEPHEMERAL-2\n</system-reminder>"
    );
  });

  it("OpenAICompatibleProvider 仅在显式支持或官方 OpenAI 端点时透传 prompt_cache_key", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const fakeFetch: typeof fetch = async (_input, init) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const thirdParty = new OpenAICompatibleProvider({
      providerLabel: "ThirdParty",
      apiKey: "sk-test",
      baseUrl: "https://third-party.example.com/v1",
      model: "demo",
      fetchImpl: fakeFetch
    });
    await thirdParty.complete({
      cacheKey: "sess-1",
      messages: [{ role: "user", content: "hi" }]
    });
    assert.equal("prompt_cache_key" in captured[0]!, false);

    const optIn = new OpenAICompatibleProvider({
      providerLabel: "OptIn",
      apiKey: "sk-test",
      baseUrl: "https://gateway.example.com/v1",
      model: "demo",
      supportsPromptCacheKey: true,
      fetchImpl: fakeFetch
    });
    await optIn.complete({
      cacheKey: "sess-2",
      messages: [{ role: "user", content: "hi" }]
    });
    assert.equal(captured[1]?.["prompt_cache_key"], "sess-2");

    const openaiOfficial = new OpenAICompatibleProvider({
      providerLabel: "OpenAI",
      apiKey: "sk-test",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      fetchImpl: fakeFetch
    });
    await openaiOfficial.complete({
      cacheKey: "sess-3",
      messages: [{ role: "user", content: "hi" }]
    });
    assert.equal(captured[2]?.["prompt_cache_key"], "sess-3");
  });
});
