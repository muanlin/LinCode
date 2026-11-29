/**
 * LinCode - P5 集成测试：验证插件化装配、工具开关、策略强制与模型替换
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig, type AppConfig } from "../../src/bootstrap.ts";
import { AgentRunnerKey, ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

test("P5 能力插件化与配置装配集成测试", async (t) => {
  await t.test("1. 通过插件配置装配后完整执行 2+3 计算工具链", async () => {
    const config: AppConfig = {
      plugins: [
        // 故意打乱插件顺序，验证拓扑排序独立于配置顺序
        { id: "agent-loop" },
        { id: "tool-calculator" },
        {
          id: "model-mock",
          config: {
            replies: [
              {
                content: "",
                finishReason: "tool_calls",
                toolCalls: [{ id: "p5-1", name: "calculator", rawArguments: '{"op":"add","a":2,"b":3}' }]
              },
              { content: "插件化计算结果是 5。", finishReason: "stop" }
            ]
          }
        },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "tools" },
        { id: "policy-readonly" }
      ]
    };

    const runtime = await startFromAppConfig(config, { includeCli: false, silentLogger: true });
    const runner = runtime.getService(AgentRunnerKey);
    const res = await runner.runTurn("请计算 2 + 3");

    assert.equal(res.status, "completed");
    assert.equal(res.reply, "插件化计算结果是 5。");
    assert.equal(res.toolCallsExecuted, 1);

    await runtime.shutdown();
  });

  await t.test("2. 禁用 tool-files-read 后，其 schema 与执行入口均消失", async () => {
    const config: AppConfig = {
      plugins: [
        { id: "model-mock" },
        { id: "policy-readonly" },
        { id: "tools" },
        { id: "tool-calculator" },
        { id: "tool-files-read", enabled: false },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "agent-loop" }
      ]
    };

    const runtime = await startFromAppConfig(config, { includeCli: false, silentLogger: true });
    const registry = runtime.getService(ToolRegistryKey);
    const executor = runtime.getService(ToolExecutorKey);

    const names = registry.listSpecs().map((s) => s.name);
    assert.deepEqual(names, ["calculator"]);

    const denied = await executor.execute({
      id: "c-read",
      name: "read_file",
      rawArguments: '{"path":"package.json"}'
    });
    assert.equal(denied.ok, false);
    assert.match(denied.output, /未知工具/);

    await runtime.shutdown();
  });

  await t.test("3. 缺少策略插件 policy-readonly 时，启动前即拒绝", async () => {
    const config: AppConfig = {
      plugins: [
        { id: "model-mock" },
        { id: "tools" },
        { id: "tool-calculator" },
        { id: "session-memory" },
        { id: "context-basic" },
        { id: "agent-loop" }
      ]
    };

    await assert.rejects(
      () => startFromAppConfig(config, { includeCli: false, silentLogger: true }),
      /缺少必需服务.*policy\.service/
    );
  });
});
