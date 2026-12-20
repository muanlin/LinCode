import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

describe("ToolExecutor 超时竞态与全局输出截断", () => {
  it("忽略 AbortSignal 的挂起工具按时超时拒绝", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["hang_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 40 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "hang_tool",
        description: "故意忽略 AbortSignal 的挂起工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: () =>
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("late"), 5_000);
          })
      });

      const res = await executor.execute({
        id: "call_hang_1",
        name: "hang_tool",
        rawArguments: "{}"
      });

      assert.equal(res.ok, false);
      assert.match(res.output, /超时/);
    } finally {
      if (timer) clearTimeout(timer);
      await runtime.shutdown();
    }
  });

  it("外部 AbortSignal 取消挂起工具时立即中止", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["hang_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 5_000 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "hang_tool",
        description: "挂起工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: () =>
          new Promise<string>((resolve) => {
            timer = setTimeout(() => resolve("late"), 5_000);
          })
      });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      const res = await executor.execute(
        {
          id: "call_cancel_1",
          name: "hang_tool",
          rawArguments: "{}"
        },
        ac.signal
      );

      assert.equal(res.ok, false);
      assert.match(res.output, /取消/);
    } finally {
      if (timer) clearTimeout(timer);
      await runtime.shutdown();
    }
  });

  it("超大工具输出会被统一截断至 maxOutputChars", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));

    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["huge_tool"] } },
        { plugin: createToolsPlugin(), config: { toolTimeoutMs: 2_000, maxOutputChars: 120 } }
      ]);

      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "huge_tool",
        description: "返回超长输出的工具",
        parameters: { type: "object", properties: {}, required: [] },
        execute: async () => "x".repeat(500)
      });

      const res = await executor.execute({
        id: "call_huge_1",
        name: "huge_tool",
        rawArguments: "{}"
      });

      assert.equal(res.ok, true);
      assert.ok(res.output.length <= 120);
      assert.match(res.output, /输出已截断/);
    } finally {
      await runtime.shutdown();
    }
  });

  it("读取版本化业务 outcome 并将业务失败保留为失败结果", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["wire_result"] } },
        { plugin: createToolsPlugin() }
      ]);
      const registry = runtime.getService(ToolRegistryKey);
      registry.register({
        name: "wire_result",
        description: "返回布线业务结果",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return "布线完成";
        },
        async executeRich() {
          return {
            output: "布线规则检查失败",
            outcome: {
              version: 1,
              status: "failed",
              retryAdvice: "verify-first",
              message: "先核对工程状态"
            }
          };
        }
      });

      const result = await runtime.getService(ToolExecutorKey).execute({
        id: "wire-result-1",
        name: "wire_result",
        rawArguments: "{}"
      });

      assert.equal(result.ok, false);
      assert.equal(result.output, "布线规则检查失败");
      assert.deepEqual(result.outcome, {
        version: 1,
        category: "business",
        status: "failed",
        retryAdvice: "verify-first",
        message: "先核对工程状态"
      });
    } finally {
      await runtime.shutdown();
    }
  });

  it("工具发现只返回已注册工具，长输出可通过引用分块回取", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createReadOnlyPolicyPlugin(),
          config: { allowedTools: ["large_output", "discover_tools", "read_tool_output"] }
        },
        { plugin: createToolsPlugin(), config: { maxOutputChars: 400 } }
      ]);
      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      registry.register({
        name: "large_output",
        description: "提供可搜索的完整构建日志",
        parameters: { type: "object", properties: {}, required: [] },
        async execute() {
          return `${"A".repeat(900)}${"B".repeat(900)}`;
        }
      });

      const discovered = await executor.execute({
        id: "discover-1",
        name: "discover_tools",
        rawArguments: '{"query":"构建日志"}'
      });
      assert.equal(discovered.ok, true);
      assert.match(discovered.output, /large_output/);
      const exact = await executor.execute({
        id: "discover-exact", name: "discover_tools", rawArguments: '{"query":"large_output, read_tool_output"}'
      });
      assert.deepEqual(JSON.parse(exact.output).map((item: { name: string }) => item.name).sort(),
        ["large_output", "read_tool_output"]);
      const mixed = await executor.execute({
        id: "discover-mixed",
        name: "discover_tools",
        rawArguments: '{"query":"output 构建日志 unknown LARGE"}'
      });
      assert.equal(mixed.ok, true);
      assert.equal(JSON.parse(mixed.output)[0].name, "large_output");

      const large = await executor.execute({
        id: "large-1",
        name: "large_output",
        rawArguments: "{}"
      });
      assert.equal(large.ok, true);
      assert.ok(large.outputReference);
      assert.match(large.output, new RegExp(large.outputReference!));

      const chunk = await executor.execute({
        id: "read-output-1",
        name: "read_tool_output",
        rawArguments: JSON.stringify({
          reference: large.outputReference,
          offset: 900,
          length: 400
        })
      });
      assert.equal(chunk.ok, true);
      assert.ok(chunk.output.includes("B".repeat(300)));
      assert.ok(!chunk.output.includes("A".repeat(300)));
    } finally {
      await runtime.shutdown();
    }
  });
});
