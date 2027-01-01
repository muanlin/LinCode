/**
 * Phase 3 (v1.5.7) 单元测试：LSP 客户端与工具、轻量辅助模型路由、ACP Stdio 服务端
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  encodeLspFrame,
  parseLspFrames,
  parseTscDiagnostics
} from "../../src/tools/lsp-client.ts";
import { createLspToolPlugin } from "../../src/plugins/builtin-tools.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createCompactionBasicPlugin } from "../../src/plugins/compaction-basic.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import type { ModelProvider } from "../../src/contracts/model.ts";
import {
  CompactionServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  SessionServiceKey,
  ToolRegistryKey,
  type ModelSwitcherService
} from "../../src/contracts/services.ts";
import { runAcpStdioServer } from "../../src/ui/acp-server.ts";
import { parseBootstrapCliArgs } from "../../src/config/cli-args.ts";

describe("Phase 3: LSP / 轻量辅助模型路由 / ACP 协议", () => {
  it("LSP Content-Length 帧编解码支持多帧与半包增量拼接", () => {
    const f1 = encodeLspFrame({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const f2 = encodeLspFrame({ jsonrpc: "2.0", id: 2, result: { ok: true } });
    const combined = Buffer.concat([f1, f2]);

    // 切分半包测试
    const part1 = combined.subarray(0, f1.length + 10);
    const part2 = combined.subarray(f1.length + 10);

    const r1 = parseLspFrames(part1);
    assert.equal(r1.messages.length, 1);
    assert.equal(r1.messages[0]?.id, 1);
    assert.equal(r1.rest.length, 10);

    const r2 = parseLspFrames(Buffer.concat([r1.rest, part2]));
    assert.equal(r2.messages.length, 1);
    assert.equal(r2.messages[0]?.id, 2);
    assert.equal(r2.rest.length, 0);
  });

  it("parseTscDiagnostics 准确解析 tsc 错误并支持按文件路径过滤", () => {
    const raw = [
      "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts(3,1): warning TS6133: 'x' is declared but its value is never read."
    ].join("\n");

    const all = parseTscDiagnostics(raw);
    assert.equal(all.length, 2);
    assert.equal(all[0]?.code, "TS2322");
    assert.equal(all[0]?.line, 12);
    assert.equal(all[1]?.severity, "warning");

    const onlyA = parseTscDiagnostics(raw, "src/a.ts");
    assert.equal(onlyA.length, 1);
    assert.equal(onlyA[0]?.path, "src/a.ts");
  });

  it("tool-lsp 插件注册只读工具 lsp_diagnostics 与 lsp_symbol", async () => {
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createLspToolPlugin(process.cwd()) }
      ]);
      const registry = runtime.getService(ToolRegistryKey);
      const diag = registry.get("lsp_diagnostics");
      const sym = registry.get("lsp_symbol");
      assert.ok(diag);
      assert.ok(sym);
      assert.equal(diag.metadata?.readOnly, true);
      assert.equal(sym.metadata?.readOnly, true);
    } finally {
      await runtime.shutdown();
    }
  });

  it("compaction-basic 在配置轻量辅助模型时优先路由压缩摘要至辅助模型", async () => {
    const runtime = new PluginRuntime();
    let mainCalls = 0;
    let fastCalls = 0;

    const mainModel: ModelProvider = {
      name: "main-heavy-model",
      async complete() {
        mainCalls += 1;
        return { content: "main summary", finishReason: "stop" };
      }
    };
    const fastModel: ModelProvider = {
      name: "fast-cheap-model",
      async complete() {
        fastCalls += 1;
        return { content: "fast summary", finishReason: "stop" };
      }
    };

    try {
      await runtime.startAll([
        { plugin: createMemorySessionPlugin() },
        {
          plugin: {
            id: "test-models",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            provides: [ModelProviderKey, ModelSwitcherKey],
            activate(ctx) {
              ctx.provide(ModelProviderKey, mainModel);
              ctx.provide(ModelSwitcherKey, {
                getCurrentModel: () => mainModel,
                listEntries: () => [],
                listProviders: () => [],
                getProvider: () => undefined,
                upsertProvider: () => { throw new Error("unused"); },
                deleteProvider: () => false,
                resetProvider: () => undefined,
                discoverModels: async () => [],
                adoptProviderModels: () => { throw new Error("unused"); },
                switchModel: () => { throw new Error("unused"); },
                getFastModel: () => fastModel,
                getFastModelId: () => "fast/cheap",
                onChange: () => () => {}
              } satisfies ModelSwitcherService);
            }
          }
        },
        {
          plugin: createCompactionBasicPlugin(),
          config: { preserveRecentGroups: 1, enableLlmSummary: true }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      session.append({ role: "user", content: "第 1 轮问题" });
      session.append({ role: "assistant", content: "第 1 轮回答" });
      session.append({ role: "user", content: "第 2 轮问题" });
      session.append({ role: "assistant", content: "第 2 轮回答" });

      const compaction = runtime.getService(CompactionServiceKey);
      const res = await compaction.compact({ force: true });
      assert.equal(res.compacted, true);
      assert.equal(fastCalls, 1);
      assert.equal(mainCalls, 0);
      assert.equal(compaction.getState("default")?.summary, "fast summary");
    } finally {
      await runtime.shutdown();
    }
  });

  it("ACP Stdio 服务端支持 initialize / session/new / session/prompt 流式推送与未知方法报错", async () => {
    const runtime = new PluginRuntime();
    await runtime.startAll([
      { plugin: createMockModelPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const input = new PassThrough();
    const output = new PassThrough();
    const outLines: string[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf-8").split("\n")) {
        if (line.trim()) outLines.push(line.trim());
      }
    });

    const serverPromise = runAcpStdioServer({ runtime, input, output });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new" })}\n`);
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { prompt: [{ type: "text", text: "你好 ACP" }] }
      })}\n`
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "unknown/method" })}\n`);
    input.end();

    await serverPromise;

    const msgs = outLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const initRes = msgs.find((m) => m["id"] === 1);
    const newRes = msgs.find((m) => m["id"] === 2);
    const promptRes = msgs.find((m) => m["id"] === 3);
    const errRes = msgs.find((m) => m["id"] === 4);
    const updates = msgs.filter((m) => m["method"] === "session/update");

    assert.ok(initRes?.["result"]);
    assert.ok((newRes?.["result"] as Record<string, unknown>)?.["sessionId"]);
    assert.equal((promptRes?.["result"] as Record<string, unknown>)?.["stopReason"], "end_turn");
    assert.ok(updates.length > 0);
    assert.equal((errRes?.["error"] as Record<string, unknown>)?.["code"], -32601);
  });

  it("parseBootstrapCliArgs 支持 acp 子命令与 --acp 标志", () => {
    assert.equal(parseBootstrapCliArgs(["acp"]).acp, true);
    assert.equal(parseBootstrapCliArgs(["--acp"]).acp, true);
    assert.throws(() => parseBootstrapCliArgs(["--acp", "--web"]));
  });

  it("tool-lsp outline 与 workspace_symbols 在无 LSP 时静态提取回退有效", async () => {
    const runtime = new PluginRuntime();
    try {
      await runtime.startAll([
        { plugin: createReadOnlyPolicyPlugin(), config: { allowedTools: ["lsp_diagnostics", "lsp_symbol"] } },
        { plugin: createToolsPlugin() },
        { plugin: createLspToolPlugin(process.cwd()) }
      ]);
      const sym = runtime.getService(ToolRegistryKey).get("lsp_symbol")!;
      const outline = await sym.execute({ action: "outline", path: "src/core/semver.ts" });
      assert.match(outline, /parseSemver/);
      assert.match(outline, /compareSemver/);

      const found = await sym.execute({ action: "workspace_symbols", query: "parseSemver" });
      assert.match(found, /parseSemver/);
    } finally {
      await runtime.shutdown();
    }
  });

  it("ACP Stdio 服务端支持运行中 session/cancel 并发中断", async () => {
    const runtime = new PluginRuntime();
    let abortedSeen = false;
    await runtime.startAll([
      {
        plugin: {
          id: "slow-model",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, {
              name: "slow-mock",
              async complete(req) {
                await new Promise<void>((resolveWait) => {
                  const timer = setTimeout(resolveWait, 5_000);
                  req.signal?.addEventListener("abort", () => {
                    abortedSeen = true;
                    clearTimeout(timer);
                    resolveWait();
                  }, { once: true });
                });
                return { content: "partial", finishReason: "stop" };
              }
            });
          }
        }
      },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() }
    ]);

    const input = new PassThrough();
    const output = new PassThrough();
    const outLines: string[] = [];
    output.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf-8").split("\n")) {
        if (line.trim()) outLines.push(line.trim());
      }
    });

    const serverPromise = runAcpStdioServer({ runtime, input, output });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { prompt: "slow" } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/cancel" })}\n`);
    input.end();

    await serverPromise;
    assert.equal(abortedSeen, true);
    const msgs = outLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal((msgs.find((m) => m["id"] === 2)?.["result"] as Record<string, unknown>)?.["cancelled"], true);
    assert.equal((msgs.find((m) => m["id"] === 1)?.["result"] as Record<string, unknown>)?.["stopReason"], "cancelled");
  });
});
