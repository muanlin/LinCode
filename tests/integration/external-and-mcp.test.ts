/**
 * LinCode - P8 集成测试：外部插件显式加载与本地 MCP 工具适配
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

  await t.test("4. mcp-client 支持 Resources 与 Prompts 发现/读取/模板展开及 /mcp 弹窗与命令", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-mcp-rp-"));
    const srvPath = join(dir, "mcp-rp-server.mjs");
    await writeFile(
      srvPath,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const req = JSON.parse(line);",
        '  if (req.method === "initialize") {',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { capabilities: { tools: {}, resources: {}, prompts: {} } } }) + '\\n');",
        '  } else if (req.method === "tools/list") {',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [] } }) + '\\n');",
        '  } else if (req.method === "resources/list") {',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { resources: [{ uri: 'file:///docs/spec.md', name: 'SpecDoc', description: '架构说明', mimeType: 'text/markdown' }] } }) + '\\n');",
        '  } else if (req.method === "resources/read") {',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { contents: [{ uri: req.params.uri, mimeType: 'text/markdown', text: '# LinCode MCP Spec\\nOK' }] } }) + '\\n');",
        '  } else if (req.method === "prompts/list") {',
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { prompts: [{ name: 'review_pr', description: '代码审查模板', arguments: [{ name: 'target', required: true }] }] } }) + '\\n');",
        '  } else if (req.method === "prompts/get") {',
        "    const target = req.params?.arguments?.target ?? 'HEAD';",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { description: 'Review', messages: [{ role: 'user', content: { type: 'text', text: 'Please review ' + target } }] } }) + '\\n');",
        "  }",
        "});"
      ].join("\n"),
      "utf8"
    );

    const runtime = await startFromAppConfig(
      {
        plugins: [
          { id: "model-mock", config: { replies: [] } },
          { id: "commands" },
          { id: "dialog-selector" },
          { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "ask" } },
          { id: "approval-deny" },
          { id: "policy-mode" },
          { id: "tools" },
          {
            id: "mcp-client",
            config: {
              servers: [{ serverName: "docsrv", command: "node", args: [srvPath], timeoutMs: 3000 }]
            }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    try {
      const { CommandRegistryKey, DialogServiceKey } = await import(
        "../../src/contracts/services.ts"
      );
      const registry = runtime.getService(ToolRegistryKey);
      const executor = runtime.getService(ToolExecutorKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      assert.ok(registry.get("mcp_list_resources"));
      assert.ok(registry.get("mcp_read_resource"));
      assert.ok(registry.get("mcp_get_prompt"));

      // Plan 模式下允许只读 MCP 资源与 Prompt 工具
      const listRes = await executor.execute({
        id: "mcp-res-list",
        name: "mcp_list_resources",
        rawArguments: "{}"
      });
      assert.equal(listRes.ok, true);
      assert.match(listRes.output, /file:\/\/\/docs\/spec\.md/);

      const readRes = await executor.execute({
        id: "mcp-res-read",
        name: "mcp_read_resource",
        rawArguments: '{"uri":"file:///docs/spec.md"}'
      });
      assert.equal(readRes.ok, true);
      assert.match(readRes.output, /# LinCode MCP Spec/);

      const promptRes = await executor.execute({
        id: "mcp-prm-get",
        name: "mcp_get_prompt",
        rawArguments: '{"name":"review_pr","arguments":{"target":"src/sdk.ts"}}'
      });
      assert.equal(promptRes.ok, true);
      assert.match(promptRes.output, /Please review src\/sdk\.ts/);

      // /mcp 命令行与弹窗交互
      const rawLines: string[] = [];
      const io = {
        info: (m: string) => rawLines.push(m),
        warn: (m: string) => rawLines.push(m),
        error: (m: string) => rawLines.push(m),
        raw: (m: string) => rawLines.push(m)
      };
      assert.equal(await commands.execute("/mcp read file:///docs/spec.md", process.cwd(), io), true);
      assert.ok(rawLines.some((l) => l.includes("# LinCode MCP Spec")));

      assert.equal(await commands.execute("/mcp", process.cwd(), io), true);
      assert.equal(dialog.isModalOpen(), true);
      const modalItems = dialog.getRenderState?.()?.items ?? [];
      assert.ok(modalItems.some((i) => i.label === "SpecDoc"));
      assert.ok(modalItems.some((i) => i.label === "review_pr"));
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
