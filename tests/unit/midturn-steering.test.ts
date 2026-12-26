import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

describe("M5 回合中途实时纠偏 (Mid-turn Steering Queue)", () => {
  it("空闲或空内容时 steer() 返回 false；工具执行中纠偏在下一步注入并触发事件", async () => {
    const requests: ModelRequest[] = [];
    const steeredEvents: string[] = [];
    let runnerRef: { steer?: (m: string, o?: { sessionId?: string }) => boolean } | undefined;
    let step = 0;

    const mockModel: ModelProvider = {
      name: "mock-steer",
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      async complete(req: ModelRequest): Promise<ModelResponse> {
        requests.push({ ...req, messages: req.messages.map((m) => ({ ...m })) });
        step += 1;
        if (step === 1) {
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [{ id: "tc_steer", name: "slow_op", rawArguments: "{}" }]
          };
        }
        return { content: "已按纠偏完成 B", finishReason: "stop" };
      }
    };

    const runtime = new PluginRuntime(() => ({ info() {}, warn() {}, error() {} }));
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
              ctx.provide(PolicyServiceKey, { evaluate: async () => ({ decision: "allow" }) });
              ctx.on<{ content: string }>("agent:turn:steered", (ev) => {
                steeredEvents.push(ev.content);
              });
            }
          }
        },
        {
          plugin: {
            id: "mock-tool",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            requires: [ToolRegistryKey],
            activate(ctx) {
              ctx.get(ToolRegistryKey).register({
                name: "slow_op",
                description: "测试工具",
                metadata: { readOnly: true },
                parameters: { type: "object", properties: {}, additionalProperties: false },
                async execute() {
                  assert.equal(runnerRef?.steer?.("改为输出 B"), true);
                  return "tool-done";
                }
              });
            }
          }
        },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin() },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      runnerRef = runner;

      assert.equal(runner.steer?.("idle"), false);
      assert.equal(runner.steer?.("   "), false);

      const res = await runner.runTurn("先做 A");
      assert.equal(res.status, "completed");
      assert.equal(res.reply, "已按纠偏完成 B");
      assert.deepEqual(steeredEvents, ["改为输出 B"]);
      assert.ok(
        requests[1]?.messages.some((m) => m.role === "user" && m.content === "改为输出 B"),
        "第二步模型请求应包含纠偏消息"
      );
      assert.ok(
        runtime.getService(SessionServiceKey).getHistory().some(
          (m) => m.role === "user" && m.content === "改为输出 B"
        )
      );
      // 回合结束后队列已清理
      assert.equal(runner.steer?.("after-end"), false);
    } finally {
      await runtime.shutdown();
    }
  });

  it("非工具终态前若存在纠偏消息，则继续下一步响应新指令", async () => {
    let runnerRef: { steer?: (m: string) => boolean } | undefined;
    let step = 0;

    const mockModel: ModelProvider = {
      name: "mock-steer-reply",
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      async complete(): Promise<ModelResponse> {
        step += 1;
        if (step === 1) {
          assert.equal(runnerRef?.steer?.("追加检查"), true);
          return { content: "初稿", finishReason: "stop" };
        }
        return { content: "已追加检查", finishReason: "stop" };
      }
    };

    const runtime = new PluginRuntime(() => ({ info() {}, warn() {}, error() {} }));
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
              ctx.provide(PolicyServiceKey, { evaluate: async () => ({ decision: "allow" }) });
            }
          }
        },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin() },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      runnerRef = runner;

      const res = await runner.runTurn("开始");
      assert.equal(res.status, "completed");
      assert.equal(res.steps, 2);
      assert.equal(res.reply, "已追加检查");
    } finally {
      await runtime.shutdown();
    }
  });
});
