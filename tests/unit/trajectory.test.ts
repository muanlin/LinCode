import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  TrajectoryServiceKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { ToolRegistryKey } from "../../src/contracts/services.ts";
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
function createCalculatorToolPlugin(): import("../../src/contracts/plugin.ts").PluginDefinition {
  return { id: "tool-calculator", version: "1.0.0", apiVersion: "1.0", requires: [ToolRegistryKey], activate(ctx) { ctx.onDispose(ctx.get(ToolRegistryKey).register(calculatorTool)); } };
}
import { createTrajectoryPlugin } from "../../src/plugins/trajectory.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  TrajectoryRecorder,
  buildTrajectoryFromHistory
} from "../../src/storage/trajectory-recorder.ts";

describe("独立执行轨迹插件与采集器 (Trajectory)", () => {
  it("TrajectoryRecorder 完整记录 Prompt、工具调用、审批决策与分叉复制", () => {
    const rec = new TrajectoryRecorder();

    rec.onTurnStart("s1", "查看 package.json");
    rec.onStepStart("s1", 1);
    rec.onPromptBuilt("s1", {
      step: 1,
      messageCount: 3,
      systemPrompts: ["Build 模式提示"],
      toolNames: ["read_file", "run_command"]
    });
    rec.onToolStart("s1", {
      callId: "c1",
      name: "read_file",
      rawArguments: '{"path":"package.json"}'
    });
    rec.onPolicyDecision("s1", {
      toolName: "read_file",
      mode: "build",
      permissionMode: "auto-safe",
      decision: "allow"
    });
    rec.onToolEnd("s1", {
      callId: "c1",
      ok: true,
      outputPreview: '{"name":"lincode"}'
    });
    rec.onStepEnd("s1", {
      step: 1,
      replyPreview: "已读取 package.json",
      usage: { promptTokens: 120, completionTokens: 35, totalTokens: 155 }
    });
    rec.onTurnEnd("s1", "completed");

    const turns = rec.getTurns("s1");
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.status, "completed");
    assert.equal(turns[0]?.steps.length, 1);
    assert.equal(turns[0]?.steps[0]?.promptInfo?.messageCount, 3);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.policy?.decision, "allow");
    assert.equal(turns[0]?.steps[0]?.usage?.promptTokens, 120);

    rec.forkSession("s1", "s1-fork");
    rec.clearSession("s1");
    assert.equal(rec.getTurns("s1").length, 0);
    assert.equal(rec.getTurns("s1-fork").length, 1);
  });

  it("buildTrajectoryFromHistory 能从持久化消息重建基础轨迹与 Token 用量", () => {
    const turns = buildTrajectoryFromHistory([
      { role: "system", content: "sys" },
      { role: "user", content: "搜索代码" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "grep", rawArguments: '{"pattern":"foo"}' }],
        usage: { promptTokens: 80, completionTokens: 20, totalTokens: 100 }
      },
      { role: "tool", toolCallId: "t1", content: "src/a.ts:1" },
      {
        role: "assistant",
        content: "找到 1 处匹配",
        usage: { promptTokens: 90, completionTokens: 30, totalTokens: 120 }
      }
    ]);

    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.source, "history");
    assert.equal(turns[0]?.steps.length, 2);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.name, "grep");
    assert.equal(turns[0]?.steps[0]?.tools[0]?.ok, true);
    assert.equal(turns[0]?.steps[0]?.usage?.totalTokens, 100);
    assert.equal(turns[0]?.steps[1]?.usage?.totalTokens, 120);
  });

  it("trajectory 插件端到端采集工具与审批轨迹，并支持弹窗钻取与纯文本输出", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: {
            replies: [
              {
                content: "",
                toolCalls: [{ id: "tc_calc", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
              },
              "2+3=5"
            ]
          }
        },
        { plugin: createModeManagerPlugin() },
        { plugin: createModePolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createCalculatorToolPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() },
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        { plugin: createTrajectoryPlugin() }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const trajectory = runtime.getService(TrajectoryServiceKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      const res = await runner.runTurn("算 2+3");
      assert.equal(res.reply, "2+3=5");

      const turns = trajectory.getTurns();
      assert.equal(turns.length, 1);
      assert.equal(turns[0]?.steps.length, 2);
      assert.equal(turns[0]?.steps[0]?.tools[0]?.name, "calculator");
      assert.equal(turns[0]?.steps[0]?.tools[0]?.policy?.decision, "allow");

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };

      // 通过 /trajectory 打开弹窗并钻取二级详情
      assert.equal(await commands.execute("/trajectory", process.cwd(), io), true);
      assert.equal(dialog.isModalOpen(), true);
      const firstItem = dialog.getRenderState?.()?.items[0];
      assert.ok(firstItem);
      dialog.handleSelectItem?.(0, firstItem);
      assert.equal(dialog.getRenderState?.()?.canGoBack, true);
      assert.ok(dialog.getRenderState?.()?.lines?.some((l) => l.includes("提示词 (Prompt)")));
      dialog.closeModal();

      // 无弹窗场景下的纯文本输出
      const cliRuntime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      try {
        await cliRuntime.startAll([
          { plugin: createMemorySessionPlugin(), config: { systemPrompt: "sys" } },
          { plugin: createCommandsPlugin() },
          { plugin: createTrajectoryPlugin() }
        ]);
        const cliLogs: string[] = [];
        await cliRuntime.getService(CommandRegistryKey).execute("/trace", process.cwd(), {
          info: (m) => cliLogs.push(m),
          warn: (m) => cliLogs.push(m),
          error: (m) => cliLogs.push(m),
          raw: (m) => cliLogs.push(m)
        });
        assert.ok(cliLogs.some((l) => l.includes("暂无执行轨迹记录")));
      } finally {
        await cliRuntime.shutdown();
      }
    } finally {
      await runtime.shutdown();
    }
  });
});

it("步骤用量只计一次，工具并行时间独立，回放识别同参、取消与未执行", async () => {
  const { buildTrajectoryFromHistory, trajectoryCosts } = await import("../../src/storage/trajectory-recorder.ts");
  const turns = buildTrajectoryFromHistory([
    { role: "user", content: "x" },
    { role: "assistant", content: "", time: { start: 20, end: 50 },
      usage: { promptTokens: 40, completionTokens: 2, totalTokens: 42, cachedPromptTokens: 0 },
      toolCalls: [{ id: "one", name: "query", rawArguments: '{"a":1,"b":2}' },
        { id: "two", name: "query", rawArguments: '{"b":2,"a":1}' }] },
    { role: "tool", content: "ok", toolCallId: "one", time: { start: 50, end: 70 } },
    { role: "tool", content: "", toolStatus: "cancelled", toolCallId: "two", toolExecuted: false, time: { start: 50, end: 55 } },
    { role: "assistant", content: "ok" }
  ]);
  const costs = trajectoryCosts(turns[0]!);
  const m = costs.get("query")!;
  assert.deepEqual([m.prompt, m.cacheKnown, m.cached, m.modelMs, m.toolMs], [40, true, 0, 30, 25]);
  assert.deepEqual([m.repeated, m.skipped, m.errors], [1, 1, 1]);
  assert.equal(costs.get("reply")?.cacheKnown, false);
});

it("subagentCosts 按角色汇总用量、缓存、待修改/异常与耗时缺失", async () => {
  const { subagentCosts } = await import("../../src/storage/trajectory-recorder.ts");
  const base = {
    backend: "builtin",
    mode: "isolated" as const,
    depth: 1,
    sessionId: "sub-1",
    task: "check",
    startedAt: "2026-12-26T10:00:00.000Z"
  };
  const costs = subagentCosts([
    {
      ...base,
      runId: "r1",
      role: "layout-designer",
      status: "completed",
      finishedAt: "2026-12-26T10:00:05.000Z",
      steps: 3,
      toolCallsExecuted: 4,
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: 60 }
    },
    {
      ...base,
      runId: "r2",
      role: "layout-designer",
      status: "failed",
      needsRevision: true,
      finishedAt: "2026-12-26T10:00:02.500Z",
      steps: 2,
      toolCallsExecuted: 1,
      progressTokens: 55
    },
    {
      ...base,
      runId: "r3",
      role: "layout-reviewer",
      status: "cancelled",
      steps: 1,
      toolCallsExecuted: 0
    }
  ]);
  const designer = costs.get("layout-designer")!;
  assert.deepEqual(
    [designer.runs, designer.steps, designer.toolCalls, designer.revisions, designer.errors],
    [2, 5, 5, 1, 0]
  );
  assert.deepEqual(
    [designer.prompt, designer.completion, designer.total, designer.cached],
    [100, 20, 175, 60]
  );
  assert.deepEqual([designer.usageKnown, designer.cacheKnown, designer.durationMs, designer.timingKnown], [false, false, 7500, true]);

  const reviewer = costs.get("layout-reviewer")!;
  assert.deepEqual([reviewer.runs, reviewer.revisions, reviewer.errors, reviewer.timingKnown, reviewer.usageKnown], [1, 0, 1, false, false]);
});

it("并行工具的子角色摘要随 JSONL 重开，保留归属、墙钟并集且剔除正文", async () => {
  const { toolSubagentUsage, recordSubagentUsage } = await import("../../src/runtime/subagent-usage.ts");
  const { toolIntervals, subagentCosts } = await import("../../src/storage/trajectory-recorder.ts");
  const { JsonlSessionStore } = await import("../../src/storage/jsonl-store.ts");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "lincode-usage-"));
  try {
    const store = new JsonlSessionStore(dir, "test");
    const receipts = await Promise.all(["a", "b"].map(id => toolSubagentUsage.run([], async () => {
      await Promise.resolve();
      const run = { role: "review", runId: id, backend: "local", status: "completed" as const,
        startedAt: new Date(0).toISOString(), finishedAt: new Date(50).toISOString(), steps: 1,
        toolCallsExecuted: 0, task: "PRIVATE", reply: "PRIVATE", usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } };
      recordSubagentUsage(run);
      return toolSubagentUsage.getStore()!;
    })));
    for (const [i, subagentUsage] of receipts.entries()) await store.appendMessage({ role: "tool", content: "",
      toolCallId: String(i), subagentUsage, time: { start: 10 * i, end: 50 + 10 * i } });
    const history = (await new JsonlSessionStore(dir, "test").readEvents())!.map(e => e.message);
    assert.doesNotMatch(JSON.stringify(history), /PRIVATE/);
    const runs = history.flatMap(m => m.subagentUsage ?? []);
    assert.deepEqual(runs.map(r => r.runId), ["a", "b"]);
    assert.equal(subagentCosts(runs).get("review")?.total, 10);
    assert.deepEqual(toolIntervals(history), { totalMs: 100, wallMs: 60 });
  } finally { await rm(dir, { force: true, recursive: true }); }
});
