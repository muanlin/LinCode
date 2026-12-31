/**
 * LinCode - 单元测试：插件化 Agent 循环与计算工具闭环
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { defineRichTool, type ToolDefinition } from "../../src/contracts/tool.ts";
import type { ModelProvider, ModelRequest } from "../../src/contracts/model.ts";
import {
  AgentGuardRegistryKey,
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { OpenAICompatibleProvider } from "../../src/model/openai-compatible-provider.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
const calculatorTool = {
  name: "calculator",
  description: "四则运算工具",
  parameters: { type: "object" as const, properties: { op: { type: "string" }, a: { type: "number" }, b: { type: "number" }, expression: { type: "string" } }, required: [] },
  async execute(args: Record<string, unknown>) {
    if (typeof args.expression === "string") return String(Function('"use strict";return (' + args.expression.replace(/[^0-9+\-*/(). ]/g, '') + ')')());
    const a = Number(args.a ?? 0), b = Number(args.b ?? 0);
    if (args.op === "div" && b === 0) throw new Error("除数不能为零");
    return String(args.op === "sub" ? a - b : args.op === "mul" ? a * b : args.op === "div" ? a / b : a + b);
  }
};

test("业务验收可拒绝越序工具和过早终态，反馈后允许继续，卸载后恢复原行为", async () => {
  const call = { id: "guard", name: "commit_result", rawArguments: "{}" };
  let committed = false;
  const provider = new MockModelProvider([
    { content: "", finishReason: "tool_calls", toolCalls: [call] }, "虚假完成", "仍然未通过",
    "过早结束", { content: "", finishReason: "tool_calls", toolCalls: [{ ...call, id: "retry" }] },
    "验收通过", "普通答复"
  ]);
  const runtime = await startAgentRuntime({ provider, tools: [{
    name: call.name, description: "commit", parameters: { type: "object", properties: {} },
    async execute() { committed = true; return "ok"; }
  }] });
  try {
    let allow = false;
    const dispose = runtime.getService(AgentGuardRegistryKey).register({
      async beforeTool(name) { return !allow && name === call.name ? "越序" : undefined; },
      pending() { return committed ? undefined : "等待确认"; }
    });
    const agent = runtime.getService(AgentRunnerKey);
    const blocked = await agent.runTurn("先提交");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.reply, "等待确认");
    assert.equal(committed, false);
    assert.doesNotMatch(JSON.stringify(runtime.getService(SessionServiceKey).getHistory()), /虚假完成|仍然未通过/);
    allow = true;
    assert.equal((await agent.runTurn("现在确认")).reply, "验收通过");
    await dispose();
    committed = false;
    assert.equal((await agent.runTurn("其他任务")).reply, "普通答复");
  } finally { await runtime.shutdown(); }
});

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

async function startAgentRuntime(options: {
  provider: ModelProvider;
  tools?: readonly ToolDefinition[];
  maxSteps?: number;
  maxDynamicSteps?: number;
  maxToolCalls?: number;
  toolTimeoutMs?: number;
  initialTools?: string[];
  discoveryTool?: string;
}): Promise<PluginRuntime> {
  const modelPlugin: PluginDefinition<unknown> = {
    id: "test-model",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ModelProviderKey],
    activate(ctx) {
      ctx.provide(ModelProviderKey, options.provider);
    }
  };

  const allowAllPolicy: PluginDefinition<unknown> = {
    id: "test-policy-allow",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [PolicyServiceKey],
    activate(ctx) {
      ctx.provide(PolicyServiceKey, {
        async evaluate() {
          return { decision: "allow" };
        }
      });
    }
  };

  const extraToolsPlugin: PluginDefinition<unknown> = {
    id: "test-extra-tools",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    activate(ctx) {
      const registry = ctx.get(ToolRegistryKey);
      for (const t of options.tools ?? []) {
        ctx.onDispose(registry.register(t));
      }
    }
  };

  const runtime = new PluginRuntime(silentLogger);
  await runtime.startAll([
    { plugin: modelPlugin },
    { plugin: allowAllPolicy },
    { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: { toolTimeoutMs: options.toolTimeoutMs } },
    { plugin: extraToolsPlugin },
    { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt: "" } },
    { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
    { plugin: createTaskPlanPlugin() as PluginDefinition<unknown>, config: {} },
    {
      plugin: createAgentLoopPlugin() as PluginDefinition<unknown>,
      config: {
        initialTools: options.initialTools,
        discoveryTool: options.discoveryTool,
        maxSteps: options.maxSteps ?? 8,
        maxDynamicSteps: options.maxDynamicSteps,
        maxToolCalls: options.maxToolCalls ?? 16
      }
    }
  ]);
  return runtime;
}

test("插件化 Agent 循环与计算工具测试", async (t) => {
  await t.test("交互工具明确报告部分进展才扩展预算，纠错回执不扩展", async () => {
    for (const stateChanged of [true, false]) {
      const provider = new MockModelProvider([
        ...["work", "inspect", "check"].map(id => ({ content: "", finishReason: "tool_calls" as const,
          toolCalls: [{ name: "flow", id, rawArguments: "{}" }] })),
        "done"
      ]);
      const runtime = await startAgentRuntime({ provider, maxSteps: 3, maxDynamicSteps: 6, tools: [defineRichTool({
        name: "flow", interactive: true, description: "workflow", parameters: { type: "object", properties: {} },
        async execute() {
          return { output: "pending", outcome: { version: 1, status: "unknown", stateChanged, retryAdvice: "verify-first" } };
        }
      })] });
      try {
        const result = await runtime.getService(AgentRunnerKey).runTurn("work");
        assert.equal(result.status, stateChanged ? "completed" : "budget_exhausted");
      } finally { await runtime.shutdown(); }
    }
  });
  await t.test("相同只读结果触发一次 steering 提示并继续执行", async () => {
    const readTool = (name: string): ToolDefinition => ({
      name,
      description: "Read a fixed value",
      parameters: { type: "object", properties: {} },
      metadata: { readOnly: true },
      async execute() { return "unchanged"; }
    });
    const calls = (suffix: string) => ["read_a", "read_b"].map((name) => ({
      id: `${suffix}-${name}`, name, rawArguments: "{}"
    }));
    const provider = new MockModelProvider([
      { content: "", finishReason: "tool_calls", toolCalls: calls("one") },
      { content: "", finishReason: "tool_calls", toolCalls: calls("two") },
      { content: "", finishReason: "tool_calls", toolCalls: calls("three") },
      "done"
    ]);
    const runtime = await startAgentRuntime({ provider, tools: [readTool("read_a"), readTool("read_b")] });
    try {
      const result = await runtime.getService(AgentRunnerKey).runTurn("inspect");
      assert.equal(result.status, "completed");
      assert.equal(result.reply, "done");
      assert.equal(provider.recordedRequests.length, 4);
      assert.ok(provider.recordedRequests[2]?.messages.some((message) => message.role === "system" && message.content.includes("相同结果")));
    } finally {
      await runtime.shutdown();
    }
  });
  await t.test("卸载取消在途模型，并等取消终态写回后再返回", async () => {
    const ready = Promise.withResolvers<void>();
    const runtime = await startAgentRuntime({
      provider: {
        name: "interruptible-model",
        async *completeStream(request: ModelRequest) {
          yield { type: "text_delta", delta: "已生成片段" };
          const aborted = Promise.withResolvers<void>();
          request.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          ready.resolve();
          await aborted.promise;
          request.signal?.throwIfAborted();
        },
        async complete() {
          throw new Error("本用例使用流式请求");
        }
      }
    });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const turn = runner.runTurn("开始");
      await ready.promise;
      // 会话进行中允许切换到其他会话，且原会话继续独立运行并在卸载时将取消终态写回原会话
      const originId = session.getSessionId?.() ?? "default";
      await session.switchSession!("other");
      assert.equal(session.getSessionId?.(), "other");
      const unloaded = await runtime.unmount("agent-loop");
      assert.deepEqual(unloaded.errors, []);
      assert.equal((await turn).status, "cancelled");
      const originMessages = await session.getSessionMessages!(originId);
      assert.match(originMessages?.at(-1)?.content ?? "", /已生成片段[\s\S]*生成已取消/);
      assert.equal(session.getSessionId?.(), "other");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("卸载会话提供者时取消在途工具并补齐对应结果", async () => {
    const ready = Promise.withResolvers<void>();
    const runtime = await startAgentRuntime({
      provider: new MockModelProvider([{
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "pending-call", name: "wait_tool", rawArguments: "{}" }]
      }]),
      tools: [{
        name: "wait_tool",
        description: "等待取消",
        parameters: { type: "object", properties: {} },
        async execute(_args, signal) {
          const aborted = Promise.withResolvers<void>();
          signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          ready.resolve();
          await aborted.promise;
          signal?.throwIfAborted();
          return "结束";
        }
      }]
    });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const turn = runner.runTurn("等待");
      await ready.promise;
      const unloaded = await runtime.unmount("session-memory");
      assert.deepEqual(unloaded.errors, []);
      assert.equal(runtime.getState("agent-loop"), "dormant");
      assert.equal((await turn).status, "cancelled");
      assert.equal(session.getHistory().find((message) => message.role === "tool")?.toolCallId, "pending-call");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("完整工具闭环：用户提问 2+3 -> 调用 calculator -> 回填结果 -> 最终回答", async () => {
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-1", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
      },
      {
        content: "2 + 3 的结果是 5。",
        finishReason: "stop"
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("计算 2 + 3");

      assert.equal(res.status, "completed");
      assert.equal(res.reply, "2 + 3 的结果是 5。");
      assert.equal(res.steps, 2);
      assert.equal(res.toolCallsExecuted, 1);

      // 验证第二次请求模型时，上下文中已包含 tool 结果 "5"
      const secondReq = provider.recordedRequests[1];
      const toolMsg = secondReq?.messages.find((m) => m.role === "tool");
      assert.equal(toolMsg?.toolCallId, "call-1");
      assert.equal(toolMsg?.content, "5");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("会话记录保存推理文本、工具元数据、模型和结束信息", async () => {
    const provider = new MockModelProvider([
      {
        content: "先算一下。",
        reasoningContent: "用户要加法，调用 calculator。",
        finishReason: "tool_calls",
        toolCalls: [{ id: "call-meta", name: "calculator", rawArguments: '{"op":"add","a":1,"b":2}' }]
      },
      {
        content: "结果是 3。",
        finishReason: "stop"
      }
    ]);
    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("计算 1 + 2");
      assert.equal(res.status, "completed");

      const history = session.getHistory();
      const firstAssistant = history.find((m) => m.role === "assistant");
      assert.equal(firstAssistant?.reasoningContent, "用户要加法，调用 calculator。");
      assert.equal(firstAssistant?.modelId, "mock");
      assert.equal(firstAssistant?.finishReason, "tool_calls");
      assert.ok(firstAssistant?.time && firstAssistant.time.start <= firstAssistant.time.end);

      const toolResult = history.find((m) => m.role === "tool");
      assert.equal(toolResult?.toolCallId, "call-meta");
      assert.equal(toolResult?.toolName, "calculator");
      assert.equal(toolResult?.toolStatus, "completed");
      assert.ok(toolResult?.time && toolResult.time.start <= toolResult.time.end);

      const lastAssistant = history.at(-1);
      assert.equal(lastAssistant?.role, "assistant");
      assert.equal(lastAssistant?.finishReason, "stop");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("异常工具参数、未知工具与除零：转为结构化错误回填，不崩溃", async () => {
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c-unknown", name: "hack_shell", rawArguments: "{}" },
          { id: "c-bad-json", name: "calculator", rawArguments: "{bad" },
          { id: "c-div-zero", name: "calculator", rawArguments: '{"op":"div","a":10,"b":0}' }
        ]
      },
      {
        content: "收到错误信息，已停止计算。",
        finishReason: "stop"
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("测试异常工具");

      assert.equal(res.status, "completed");
      assert.equal(res.toolCallsExecuted, 3);

      const toolMsgs = session.getHistory().filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 3);
      assert.match(toolMsgs[0]?.content ?? "", /未知工具/);
      assert.match(toolMsgs[1]?.content ?? "", /不是合法的 JSON/);
      assert.match(toolMsgs[2]?.content ?? "", /除数不能为零/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("预算耗尽保护：无限请求工具的 Mock 在达到 maxSteps 时受控停止", async () => {
    const infiniteToolReply = {
      content: "",
      finishReason: "tool_calls" as const,
      toolCalls: [{ id: "loop-call", name: "calculator", rawArguments: '{"op":"add","a":1,"b":1}' }]
    };
    const provider = new MockModelProvider([
      infiniteToolReply,
      infiniteToolReply,
      infiniteToolReply
    ]);

    const runtime = await startAgentRuntime({
      provider,
      tools: [calculatorTool],
      maxSteps: 2,
      maxToolCalls: 10
    });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("一直算下去");

      assert.equal(res.status, "budget_exhausted");
      assert.equal(res.steps, 2);
      assert.equal(res.toolCallsExecuted, 2);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("工具额度用尽：拒绝后续调用并让模型输出一次收尾总结，终态仍为 budget_exhausted", async () => {
    const toolCall = (id: string) => ({ id, name: "calculator", rawArguments: '{"op":"add","a":1,"b":1}' });
    const provider = new MockModelProvider([
      { content: "", finishReason: "tool_calls", toolCalls: [toolCall("c-1"), toolCall("c-2")] },
      { content: "", finishReason: "tool_calls", toolCalls: [toolCall("c-3"), toolCall("c-4")] },
      { content: "已完成：工程已创建；未完成：布线。", finishReason: "stop" }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool], maxToolCalls: 2 });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("一直算下去直到额度用完");

      assert.equal(res.status, "budget_exhausted");
      assert.equal(res.steps, 3);
      assert.equal(res.toolCallsExecuted, 2);
      assert.match(res.reply, /已完成：工程已创建/);

      // 超额调用成对回填错误结果；收尾请求带有不再调用工具的系统提示
      const rejected = session.getHistory().filter((m) => m.role === "tool" && m.toolCallId === "c-3");
      assert.match(rejected[0]?.content ?? "", /已超出单轮最大工具调用次数/);
      assert.ok(
        provider.recordedRequests[2]?.messages.some(
          (message) => message.role === "system" && message.content.includes("工具额度收尾")
        )
      );
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("预算收尾提醒：剩余工具额度降至阈值时注入一次系统提醒", async () => {
    const toolCall = { id: "runway-1", name: "calculator", rawArguments: '{"op":"add","a":1,"b":1}' };
    const provider = new MockModelProvider([
      { content: "", finishReason: "tool_calls", toolCalls: [toolCall] },
      { content: "完成。", finishReason: "stop" }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool], maxToolCalls: 16 });
    try {
      const res = await runtime.getService(AgentRunnerKey).runTurn("算一次");
      assert.equal(res.status, "completed");
      assert.ok(
        provider.recordedRequests[1]?.messages.some(
          (message) => message.role === "system" && message.content.includes("剩余约 6 步推理 / 15 次工具调用")
        )
      );
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("取消信号：请求前取消应返回 cancelled", async () => {
    const provider = new MockModelProvider(["不会到达"]);
    const controller = new AbortController();
    controller.abort();

    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const res = await runner.runTurn("被取消的任务", controller.signal);
      assert.equal(res.status, "cancelled");
      assert.equal(res.steps, 0);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("同批多个 toolCalls 执行中途取消时为所有剩余调用补齐 tool 结果", async () => {
    const controller = new AbortController();
    const abortingTool: ToolDefinition = {
      name: "abort_on_first",
      description: "触发取消的工具",
      parameters: { type: "object", properties: {}, required: [] },
      async execute() {
        controller.abort();
        return "first-ok";
      }
    };
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c1", name: "abort_on_first", rawArguments: "{}" },
          { id: "c2", name: "abort_on_first", rawArguments: "{}" }
        ]
      }
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [abortingTool] });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("批量取消", controller.signal);
      assert.equal(res.status, "cancelled");
      const toolMsgs = session.getHistory().filter((m) => m.role === "tool");
      assert.equal(toolMsgs.length, 2);
      assert.deepEqual(
        toolMsgs.map((m) => m.toolCallId),
        ["c1", "c2"]
      );
      assert.match(toolMsgs[1]?.content ?? "", /已取消/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("无效 JSON 在执行前去重，后续修正参数仍执行且结果按 ID 配对", async () => {
    let executions = 0;
    const buildTool: ToolDefinition = {
      name: "build_project",
      description: "构建项目",
      parameters: {
        type: "object",
        properties: { project: { type: "string" }, fix: { type: "string" } },
        required: ["project", "fix"]
      },
      async execute() {
        executions += 1;
        return "build completed";
      }
    };
    const replies = ["{bad", "{bad", "{bad", "{bad", '{"project":"board","fix":"valid"}'].map(
      (rawArguments, index) => ({
        content: "",
        finishReason: "tool_calls" as const,
        toolCalls: [{ id: `build-${index + 1}`, name: "build_project", rawArguments }]
      })
    );
    const provider = new MockModelProvider([...replies, "构建完成"]);
    const runtime = await startAgentRuntime({ provider, tools: [buildTool] });
    try {
      const session = runtime.getService(SessionServiceKey);
      const result = await runtime.getService(AgentRunnerKey).runTurn("连续构建并修正参数");
      const toolMessages = session.getHistory().filter((message) => message.role === "tool");

      assert.equal(result.status, "completed");
      assert.equal(executions, 1);
      assert.deepEqual(toolMessages.map((message) => message.toolCallId), [
        "build-1",
        "build-2",
        "build-3",
        "build-4",
        "build-5"
      ]);
      assert.match(toolMessages[0]?.content ?? "", /build_project.*不是合法的 JSON.*位置/);
      assert.match(toolMessages[1]?.content ?? "", /无进展重复调用/);
      assert.equal(toolMessages[4]?.content, "build completed");
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("交错只读轮询与 JSON 键顺序变化不能绕过重复构建拦截", async () => {
    let buildExecutions = 0;
    let pollExecutions = 0;
    const buildTool: ToolDefinition = {
      name: "build_project",
      description: "构建项目",
      parameters: { type: "object", properties: { path: { type: "string" }, target: { type: "string" } } },
      async execute() {
        buildExecutions += 1;
        throw new Error("build failed");
      }
    };
    const pollTool: ToolDefinition = {
      name: "poll_build",
      description: "只读构建状态轮询",
      parameters: { type: "object", properties: { id: { type: "string" } } },
      metadata: { readOnly: true },
      async execute() {
        pollExecutions += 1;
        return "still running";
      }
    };
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "build-a", name: "build_project", rawArguments: '{"path":"eda","target":"flash"}' }]
      },
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "poll-1", name: "poll_build", rawArguments: '{"id":"job-1"}' }]
      },
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "poll-2", name: "poll_build", rawArguments: '{"id":"job-1"}' }]
      },
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "build-b", name: "build_project", rawArguments: '{"target":"flash","path":"eda"}' }]
      },
      "已停止重复构建"
    ]);

    const runtime = await startAgentRuntime({ provider, tools: [buildTool, pollTool] });
    try {
      const session = runtime.getService(SessionServiceKey);
      const result = await runtime.getService(AgentRunnerKey).runTurn("构建并轮询");
      const toolMessages = session.getHistory().filter((message) => message.role === "tool");

      assert.equal(result.status, "completed");
      assert.equal(buildExecutions, 1);
      assert.equal(pollExecutions, 2);
      assert.deepEqual(toolMessages.map((message) => message.toolCallId), [
        "build-a",
        "poll-1",
        "poll-2",
        "build-b"
      ]);
      assert.match(toolMessages[3]?.content ?? "", /无进展重复调用/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("任务工具投影可按需发现并启用当前注册的缺失工具", async () => {
    let executions = 0;
    const buildTool: ToolDefinition = {
      name: "build_project",
      description: "构建指定 EDA 工程",
      parameters: { type: "object", properties: { project: { type: "string" } } },
      async execute() {
        executions += 1;
        return "build complete";
      }
    };
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "discover-build",
          name: "discover_tools",
          rawArguments: '{"query":"build_project"}'
        }]
      },
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "invoke-build",
          name: "build_project",
          rawArguments: '{"project":"eda"}'
        }]
      },
      "工程构建成功"
    ]);
    const runtime = await startAgentRuntime({ provider, tools: [buildTool] });
    try {
      const result = await runtime.getService(AgentRunnerKey).runTurn(
        "构建 EDA 工程",
        undefined,
        { toolNames: [] }
      );
      const firstToolNames = provider.recordedRequests[0]?.tools?.map((tool) => tool.name) ?? [];
      const secondToolNames = provider.recordedRequests[1]?.tools?.map((tool) => tool.name) ?? [];

      assert.equal(result.status, "completed");
      assert.equal(executions, 1);
      assert.deepEqual(firstToolNames.sort(), ["discover_tools", "read_tool_output"]);
      assert.ok(secondToolNames.includes("build_project"));
      assert.ok(!firstToolNames.includes("build_project"));
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("应用的初始工具与检索结果只影响本轮，显式投影优先", async () => {
    const provider = new MockModelProvider([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "lookup", rawArguments: "{}" }] },
      "ok", "ok"
    ]);
    const lookup: ToolDefinition = {
      name: "lookup", description: "查找", parameters: { type: "object", properties: {} },
      async execute() { return JSON.stringify({ tools: [{ name: "calculator" }, { name: "missing" }] }); }
    };
    const runtime = await startAgentRuntime({ provider, tools: [lookup, calculatorTool], initialTools: [], discoveryTool: "lookup" });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      await runner.runTurn("查询");
      await runner.runTurn("新任务", undefined, { toolNames: [] });
      const names = provider.recordedRequests.map((req) => req.tools?.map((tool) => tool.name).sort());
      assert.deepEqual(names, [
        ["discover_tools", "lookup", "read_tool_output"],
        ["calculator", "discover_tools", "lookup", "read_tool_output"],
        ["discover_tools", "read_tool_output"]
      ]);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("业务终止信号阻止同批后续写入并仅请求一次无工具摘要", async () => {
    let writes = 0;
    const stop: ToolDefinition = {
      name: "route", description: "布线", parameters: { type: "object", properties: {} },
      async execute() { throw new Error("unexpected"); },
      async executeRich() {
        return { output: "回读未确认", outcome: { version: 1, status: "unknown", retryAdvice: "verify-first", stopToolCalls: true } };
      }
    };
    const pour: ToolDefinition = {
      name: "pour", description: "调用 route 后铺铜", parameters: { type: "object", properties: {} },
      async execute() { writes++; return "ok"; }
    };
    const provider = new MockModelProvider([{
      content: "", finishReason: "tool_calls",
      toolCalls: [stop, pour].map(({ name }) => ({ id: name, name, rawArguments: "{}" }))
    }, "已停止"]);
    const runtime = await startAgentRuntime({ provider, tools: [stop, pour] });
    try {
      const result = await runtime.getService(AgentRunnerKey).runTurn("执行");
      assert.equal(writes, 0);
      assert.equal(provider.recordedRequests.length, 2);
      assert.equal(provider.recordedRequests.at(-1)?.tools?.length, 0);
      assert.equal(result.status, "blocked");
      assert.match(result.reply, /已停止/);
      assert.match(result.reply, /回读未确认/);
    } finally {
      await runtime.shutdown();
    }
  });

  for (const markup of ["<｜DSML｜ calls>", "< | DSML | calls>"]) {
    await t.test(`收尾丢弃伪调用并保留阻断原因 ${markup}`, async () => {
      let runs = 0;
      const stop: ToolDefinition = {
        name: "route", description: "布线", parameters: { type: "object", properties: {} },
        async execute() { throw new Error("unexpected"); },
        async executeRich() {
          runs++;
          return { output: "详细日志", outcome: { version: 1, status: "unknown", retryAdvice: "verify-first", stopToolCalls: true, message: "客户端回读未确认" } };
        }
      };
      const provider = new MockModelProvider([
        { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "route", rawArguments: "{}" }] },
        { content: `${markup}\n<｜DSML｜ invoke name="route">`, finishReason: "tool_calls",
          toolCalls: [{ id: "2", name: "route", rawArguments: "{}" }] }
      ]);
      const runtime = await startAgentRuntime({ provider, tools: [stop] });
      try {
        const result = await runtime.getService(AgentRunnerKey).runTurn("执行");
        assert.equal(result.status, "blocked");
        assert.equal(runs, 1);
        assert.match(result.reply, /客户端回读未确认/);
        assert.doesNotMatch(result.reply, /DSML/);
        assert.doesNotMatch(runtime.getService(SessionServiceKey).getHistory().at(-1)?.content ?? "", /DSML/);
      } finally {
        await runtime.shutdown();
      }
    });
  }

  for (const vary of [true, false]) {
    await t.test(`相同业务失败或连续拦截均提前收尾，变更参数=${vary}`, async () => {
      let runs = 0;
      const write: ToolDefinition = {
        name: "apply_change", description: "写入", parameters: { type: "object", properties: { id: { type: "number" } } },
        async execute() { throw new Error("unexpected"); },
        async executeRich() {
          runs++;
          return { output: "已回滚", outcome: { version: 1, status: "failed", retryAdvice: "correct-input", message: "相同错误" } };
        }
      };
      const provider = new MockModelProvider([
        ...Array.from({ length: vary ? 4 : 5 }, (_, i) => ({
          content: "", finishReason: "tool_calls" as const,
          toolCalls: [{ id: String(i), name: write.name, rawArguments: JSON.stringify({ id: vary ? i : 1 }) }]
        })),
        "写入失败，已回滚"
      ]);
      const runtime = await startAgentRuntime({ provider, tools: [write] });
      try {
        const result = await runtime.getService(AgentRunnerKey).runTurn("修改");
        assert.equal(result.status, "blocked");
        assert.equal(runs, vary ? 4 : 1);
        assert.equal(provider.recordedRequests.at(-1)?.tools?.length, 0);
        assert.equal(runtime.getService(SessionServiceKey).getHistory().filter((m) => m.role === "tool").length, vary ? 4 : 5);
      } finally {
        await runtime.shutdown();
      }
    });
  }

  await t.test("只读预检阻断后跨查询和参数变化提示切换，保留查阅、修正和完整历史", async () => {
    const plan: ToolDefinition = {
      name: "preflight", description: "预检", metadata: { readOnly: true },
      parameters: { type: "object", properties: { n: { type: "number" } } },
      async execute() { throw new Error("unexpected"); },
      async executeRich({ n }) {
        return n === 5 ? { output: "通过" } : { output: "冲突" + String(n),
          outcome: { version: 1, status: "failed", stateChanged: false, retryAdvice: "correct-input", message: "冲突" + String(n) } };
      }
    };
    const lookup: ToolDefinition = {
      name: "lookup", description: "查找", metadata: { readOnly: true }, parameters: plan.parameters,
      async execute({ n }) { return JSON.stringify({ tools: [{ name: plan.name, description: plan.description,
        parameters: plan.parameters, required: ["n"] }, { name: "missing", description: "未加载" }], nextOffset: n }); }
    };
    const provider = new MockModelProvider([
      ...[plan, lookup, lookup, lookup, plan, plan].map(({ name }, n) => ({
        content: "", finishReason: "tool_calls" as const,
        toolCalls: [{ id: String(n), name, rawArguments: JSON.stringify({ n }) }]
      })), "已完成"
    ]);
    const runtime = await startAgentRuntime({ provider, tools: [plan, lookup], initialTools: [plan.name], discoveryTool: "lookup" });
    try {
      const result = await runtime.getService(AgentRunnerKey).runTurn("评估");
      assert.equal(result.status, "completed");
      const prompts = provider.recordedRequests.map(r => r.messages.filter(m => m.role === "system").map(m => m.content).join(""));
      assert.match(prompts[4]!, /预检|preflight/);
      assert.match(prompts[4]!, /查阅文件或工具目录 3 次/);
      assert.match(prompts[5]!, /又遇阻/);
      assert.doesNotMatch(prompts[6]!, /策略检查/);
      const receipt = provider.recordedRequests[2]!.messages.find(m => m.role === "tool" && m.toolName === "lookup")!.content;
      assert.doesNotMatch(receipt, /parameters|预检/);
      assert.match(receipt, /required.*未加载.*nextOffset/);
      assert.match(runtime.getService(SessionServiceKey).getHistory().find(m => m.toolName === "lookup")!.content, /parameters/);
    } finally { await runtime.shutdown(); }
  });

  await t.test("任务检查点在工具续跑后的后续模型请求中重新注入", async () => {
    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{
          id: "checkpoint-calc",
          name: "calculator",
          rawArguments: '{"op":"add","a":2,"b":3}'
        }]
      },
      "计算完成"
    ]);
    const runtime = await startAgentRuntime({ provider, tools: [calculatorTool] });
    try {
      runtime.getService(TaskPlanServiceKey).setPlan("完成计算", [
        { id: "step-1", title: "运行计算器", status: "in_progress" },
        { id: "step-2", title: "核对结果", status: "pending" }
      ]);

      const result = await runtime.getService(AgentRunnerKey).runTurn("继续执行");
      const continuation = provider.recordedRequests[1];

      assert.equal(result.status, "completed");
      assert.ok(continuation?.messages.some((message) =>
        message.role === "system" &&
        message.content.includes("任务检查点") &&
        message.content.includes("运行计算器 [in_progress]")
      ));
    } finally {
      await runtime.shutdown();
    }
  });
});

test("有待验收任务时交接保留脱敏的模型失败原因和请求编号", async () => {
  const id = "12345678-1234-1234-1234-123456789abc";
  const provider = new OpenAICompatibleProvider({
    providerLabel: "test", apiKey: "test", baseUrl: "https://test.invalid/v1", model: "test",
    fetchImpl: async () => Response.json({ error: { code: "InvalidParameter", message: "private-prompt" },
      request_id: id }, { status: 400 })
  });
  const runtime = await startAgentRuntime({ provider });
  try {
    runtime.getService(AgentGuardRegistryKey).register({
      async beforeTool() { return undefined; },
      pending() { return "待验收"; },
      async handoff(reason) { return "未完成。" + reason; }
    });
    const result = await runtime.getService(AgentRunnerKey).runTurn("继续");
    assert.equal(result.status, "partial");
    assert.match(result.reply, /HTTP 400.*请求参数/);
    assert.ok(result.reply.includes(id));
    assert.doesNotMatch(JSON.stringify(runtime.getService(SessionServiceKey).getHistory()), /private-prompt/);
    assert.equal(provider.callsUsed, 1);
  } finally { await runtime.shutdown(); }
});

test("插件可用已知事实收尾，不把部分结论写成验收成功", async () => {
  for (const maxSteps of [1, 4]) {
    const runtime = await startAgentRuntime({ maxSteps, provider: new MockModelProvider(["虚假完成", "仍未通过"]) });
    try {
      runtime.getService(AgentGuardRegistryKey).register({
        async beforeTool() { return undefined; },
        pending() { return "等待审核"; },
        async handoff(reason) { return "未完成，保留检查点。" + reason; }
      });
      const result = await runtime.getService(AgentRunnerKey).runTurn("继续");
      assert.equal(result.status, "partial");
      assert.match(result.reply, /保留检查点/);
      assert.equal(runtime.getService(SessionServiceKey).getHistory().at(-1)?.content, result.reply);
      assert.doesNotMatch(JSON.stringify(runtime.getService(SessionServiceKey).getHistory()), /虚假完成|仍未通过/);
    } finally { await runtime.shutdown(); }
  }
});
