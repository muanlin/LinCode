/**
 * LinCode - P8 集成测试：外部插件显式加载与本地 MCP 工具适配
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

test("P8 外部插件与 MCP 集成测试", async (t) => {
  await t.test("1. 通过配置 modulePath 加载外部插件，且同样受策略插件管控", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "external-echo-upper",
            modulePath: "./examples/04-external-plugin/hello-tool-plugin.ts"
          },
          { id: "policy-readonly", config: { allowedTools: ["echo_upper"] } },
          { id: "tools" }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    const registry = runtime.getService(ToolRegistryKey);
    const executor = runtime.getService(ToolExecutorKey);
    assert.ok(registry.get("echo_upper"));

    const res = await executor.execute({
      id: "ext-1",
      name: "echo_upper",
      rawArguments: '{"text":"hello lincode"}'
    });
    assert.equal(res.ok, true);
    assert.equal(res.output, "HELLO LINCODE");

    await runtime.shutdown();
    assert.equal(runtime.hasService(ToolRegistryKey), false);
  });

  await t.test("2. 连接本地 MCP 测试服务：发现工具、受策略管控并随停机释放进程", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "mcp-client",
            config: {
              serverName: "demo",
              command: process.execPath,
              args: ["./examples/05-mock-mcp-server/server.mjs"],
              timeoutMs: 3000
            }
          },
          // 默认策略未放行 mcp_demo__reverse_text，先验证被策略拦截，再单独测放行
          { id: "policy-readonly" },
          { id: "tools" }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    const registry = runtime.getService(ToolRegistryKey);
    const executor = runtime.getService(ToolExecutorKey);
    assert.ok(registry.get("mcp_demo__reverse_text"));

    const denied = await executor.execute({
      id: "mcp-denied",
      name: "mcp_demo__reverse_text",
      rawArguments: '{"text":"abc"}'
    });
    assert.equal(denied.ok, false);
    assert.match(denied.output, /策略拒绝/);
    await runtime.shutdown();

    // 第二次：策略显式放行 mcp_demo__reverse_text
    const rtAllowed = await startFromAppConfig(
      {
        plugins: [
          {
            id: "mcp-client",
            config: {
              serverName: "demo",
              command: process.execPath,
              args: ["./examples/05-mock-mcp-server/server.mjs"],
              timeoutMs: 3000
            }
          },
          { id: "policy-readonly", config: { allowedTools: ["mcp_demo__reverse_text"] } },
          { id: "tools" }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    const okRes = await rtAllowed.getService(ToolExecutorKey).execute({
      id: "mcp-ok",
      name: "mcp_demo__reverse_text",
      rawArguments: '{"text":"LinCode"}'
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.output, "edoCniL");

    await rtAllowed.shutdown();
  });
});
