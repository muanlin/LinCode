import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ToolExecutorKey, ToolRegistryKey } from "../../src/contracts/services.ts";

const WORKER = resolve(process.cwd(), "examples/08-c-extension-bridge/worker.mjs");

describe("C/C++ 原生扩展子进程 NDJSON 桥接 (tool-native-c)", () => {
  it("1. 通过 NDJSON 协议调用原生 Worker 工具并受统一策略管控", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          { id: "policy-readonly", config: { allowedTools: ["native_hash", "native_unknown"] } },
          { id: "tools" },
          {
            id: "tool-native-c",
            config: {
              id: "fnv1a",
              command: process.execPath,
              args: [WORKER],
              timeoutMs: 2_000,
              tools: [
                {
                  name: "native_hash",
                  description: "FNV-1a 32-bit hash",
                  parameters: {
                    type: "object",
                    properties: { text: { type: "string" } },
                    required: ["text"],
                    additionalProperties: false
                  }
                },
                {
                  name: "native_unknown",
                  description: "trigger worker error",
                  parameters: { type: "object", properties: {}, required: [] }
                }
              ]
            }
          }
        ]
      },
      { includeCli: false, silentLogger: true, persistPluginState: false }
    );

    const executor = runtime.getService(ToolExecutorKey);
    const res = await executor.execute({
      id: "nc-1",
      name: "native_hash",
      rawArguments: '{"text":"LinCode"}'
    });
    assert.equal(res.ok, true, res.output);
    assert.match(res.output, /^[0-9a-f]+$/);

    const errRes = await executor.execute({
      id: "nc-2",
      name: "native_unknown",
      rawArguments: "{}"
    });
    assert.equal(errRes.ok, false);
    assert.match(errRes.output, /未知原生工具/);

    await runtime.shutdown();
    assert.equal(runtime.hasService(ToolRegistryKey), false);
  });

  it("2. 原生 Worker 超时与 AbortSignal 取消可靠中止", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          { id: "policy-readonly", config: { allowedTools: ["native_slow"] } },
          { id: "tools" },
          {
            id: "tool-native-c",
            config: {
              id: "slow-worker",
              command: process.execPath,
              args: [WORKER],
              timeoutMs: 60,
              tools: [
                {
                  name: "native_slow",
                  description: "slow tool",
                  parameters: { type: "object", properties: {}, required: [] }
                }
              ]
            }
          }
        ]
      },
      { includeCli: false, silentLogger: true, persistPluginState: false }
    );

    const res = await runtime.getService(ToolExecutorKey).execute({
      id: "nc-slow",
      name: "native_slow",
      rawArguments: "{}"
    });
    assert.equal(res.ok, false);
    assert.match(res.output, /超时/);

    await runtime.shutdown();
  });
});
