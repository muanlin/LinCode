/**
 * LinCode - agent-memory 持久化项目记忆单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentInstructionRegistryPlugin } from "../../src/plugins/agent-instructions.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createAgentMemoryPlugin } from "../../src/plugins/agent-memory.ts";
import { AgentInstructionRegistryKey, MemoryServiceKey } from "../../src/contracts/services.ts";

test("agent-memory 持久化、检索、幂等更新、密钥脱敏与钉选注入", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-memory-"));
  const prevSecret = process.env["TEST_FAKE_MEM_API_KEY"];
  process.env["TEST_FAKE_MEM_API_KEY"] = "sk-super-secret-value-123456";
  try {
    const startRuntime = async () => {
      const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt.startAll([
        { plugin: createAgentInstructionRegistryPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createAgentMemoryPlugin(dir), config: { rootDir: dir } }
      ]);
      return rt;
    };

    const rt1 = await startRuntime();
    const mem1 = rt1.getService(MemoryServiceKey);
    const saved = await mem1.save({
      title: "验证命令约定",
      content: "Windows 下使用 npm.cmd run typecheck，且绝不能记录 sk-super-secret-value-123456",
      category: "convention",
      tags: ["windows", "verify"],
      pinned: true
    });
    assert.doesNotMatch(saved.content, /sk-super-secret-value-123456/);
    assert.equal(saved.pinned, true);

    // 同标题幂等更新
    const updated = await mem1.save({
      title: "验证命令约定",
      content: "Windows 下使用 npm.cmd run typecheck && npm.cmd test",
      category: "convention",
      tags: ["windows", "verify"]
    });
    assert.equal(updated.id, saved.id);
    assert.equal(updated.pinned, true);
    await rt1.shutdown();

    // 重新启动后可从磁盘恢复并注入 pinned 摘要
    const rt2 = await startRuntime();
    const mem2 = rt2.getService(MemoryServiceKey);
    const hits = await mem2.search("typecheck", { category: "convention" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.record.id, saved.id);

    const inst = await rt2.getService(AgentInstructionRegistryKey).collect(
      { sessionId: "s1", mode: "build", input: "hi", placement: "static" },
      1000
    );
    assert.ok(inst.some((t) => t.includes("验证命令约定")));

    assert.equal(await mem2.remove(saved.id), true);
    assert.equal((await mem2.list()).length, 0);
    await rt2.shutdown();
  } finally {
    if (prevSecret === undefined) delete process.env["TEST_FAKE_MEM_API_KEY"];
    else process.env["TEST_FAKE_MEM_API_KEY"] = prevSecret;
    await rm(dir, { recursive: true, force: true });
  }
});
