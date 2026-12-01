/**
 * LinCode - P3-3 & P3-4 单元测试：只读文件工具边界防御与工具单次超时
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "../../src/contracts/tool.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { createListFilesTool, createReadFileTool } from "../../src/tools/files-read.ts";
import { runAgentTurn } from "../../src/loop/agent-loop.ts";

test("P3-3 只读文件工具与路径越界防御测试", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "lincode-p3-"));
  await mkdir(join(workDir, "docs"));
  await writeFile(join(workDir, "hello.txt"), "Hello LinCode!", "utf-8");
  await writeFile(join(workDir, "docs", "note.txt"), "0123456789ABCDEF", "utf-8");
  await writeFile(join(workDir, ".env"), "SECRET=123456", "utf-8");

  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const listTool = createListFilesTool({ rootDir: workDir, maxEntries: 10 });
  const readTool = createReadFileTool({ rootDir: workDir, maxReadBytes: 10 });

  await t.test("list_files 正常列出工作目录并隐藏 .env 内容无关性", async () => {
    const out = await listTool.execute({});
    assert.match(out, /docs\//);
    assert.match(out, /hello\.txt/);
  });

  await t.test("read_file 正常读取并在超出 maxReadBytes 时截断", async () => {
    const small = await readTool.execute({ path: "hello.txt", maxBytes: 10 });
    assert.match(small, /^Hello LinC/);
    assert.match(small, /已截断/);
  });

  await t.test("安全防御：拒绝 ../ 越界、绝对路径越界与读取 .env", async () => {
    await assert.rejects(() => readTool.execute({ path: "../outside.txt" }), /超出允许的工作目录/);
    await assert.rejects(() => listTool.execute({ path: ".." }), /超出允许的工作目录/);
    await assert.rejects(() => readTool.execute({ path: tmpdir() }), /超出允许的工作目录/);
    await assert.rejects(() => readTool.execute({ path: ".env" }), /禁止访问敏感路径/);
  });

  await t.test("P3-4 单次工具超时：在 Agent 循环中转为结构化错误并继续", async () => {
    const slowTool: ToolDefinition = {
      name: "slow_tool",
      description: "模拟卡死的工具",
      parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
      execute: () => new Promise(() => {})
    };

    const provider = new MockModelProvider([
      {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "slow-1", name: "slow_tool", rawArguments: "{}" }]
      },
      {
        content: "工具超时，已终止该操作。",
        finishReason: "stop"
      }
    ]);

    const history: ChatMessage[] = [];
    const res = await runAgentTurn(provider, [slowTool], history, "执行慢工具", {
      toolTimeoutMs: 30
    });

    assert.equal(res.status, "completed");
    assert.equal(res.reply, "工具超时，已终止该操作。");
    const toolMsg = history.find((m) => m.role === "tool");
    assert.match(toolMsg?.content ?? "", /超时/);
  });

  await t.test("允许工作区内 ..meta.json 等双点开头文件名，且大小写不敏感拦截 .GIT/config", async () => {
    await writeFile(join(workDir, "..meta.json"), '{"ok":true}', "utf-8");
    const metaOut = await readTool.execute({ path: "..meta.json" });
    assert.match(metaOut, /"ok":true/);

    await mkdir(join(workDir, ".GIT"), { recursive: true });
    await writeFile(join(workDir, ".GIT", "config"), "[core]", "utf-8");
    await assert.rejects(() => readTool.execute({ path: ".GIT/config" }), /敏感路径/);
  });
});
