/**
 * LinCode - P8 集成测试：外部插件显式加载与本地 MCP 工具适配
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ModeServiceKey, ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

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

  await t.test("3. mcp-client 支持多服务配置、stderr 消费、isError 报错映射与 policy-mode 联动", async () => {
    const mockErrorServerScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      process.stderr.write("mock stderr startup log\\n");
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const req = JSON.parse(line);
        if (req.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");
        } else if (req.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [{ name: "fail_op", description: "always fail", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
        } else if (req.method === "tools/call") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "远程工具执行失败" }] } }) + "\\n");
        }
      });
    `;

    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "mcp-client",
            config: {
              servers: [
                {
                  serverName: "demo",
                  command: process.execPath,
                  args: ["./examples/05-mock-mcp-server/server.mjs"],
                  timeoutMs: 3000
                },
                {
                  serverName: "errsrv",
                  command: process.execPath,
                  args: ["-e", mockErrorServerScript],
                  timeoutMs: 3000
                }
              ]
            }
          },
          { id: "mode-manager", config: { defaultMode: "plan" } },
          { id: "policy-mode", config: { requireApprovalInBuild: false } },
          { id: "tools" }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      const mode = runtime.getService(ModeServiceKey);

      assert.ok(registry.get("mcp_demo__reverse_text"));
      assert.ok(registry.get("mcp_errsrv__fail_op"));

      // Plan 模式下禁止执行 MCP 工具
      const planDenied = await executor.execute({
        id: "mcp-plan-deny",
        name: "mcp_demo__reverse_text",
        rawArguments: '{"text":"abc"}'
      });
      assert.equal(planDenied.ok, false);
      assert.match(planDenied.output, /Plan 只读模式/);

      // Build 模式 allow-all 放行 MCP 工具
      mode.setMode("build");
      const buildOk = await executor.execute({
        id: "mcp-build-ok",
        name: "mcp_demo__reverse_text",
        rawArguments: '{"text":"LinCode"}'
      });
      assert.equal(buildOk.ok, true);
      assert.equal(buildOk.output, "edoCniL");

      // isError: true 必须映射为 ok: false
      const errRes = await executor.execute({
        id: "mcp-is-error",
        name: "mcp_errsrv__fail_op",
        rawArguments: "{}"
      });
      assert.equal(errRes.ok, false);
      assert.match(errRes.output, /远程工具执行失败/);
    } finally {
      await runtime.shutdown();
    }
  });
});
