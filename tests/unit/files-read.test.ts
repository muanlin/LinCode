/**
 * LinCode - 单元测试：只读文件工具边界防御与工具单次超时
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import type { ToolDefinition } from "../../src/contracts/tool.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import {
  createListFilesTool,
  createReadFileTool,
  createReadImageTool,
  parseImageDimensions,
  sniffImageMediaType
} from "../../src/tools/files-read.ts";

test("只读文件工具与路径越界防御测试", async (t) => {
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

  await t.test("read_file 正常读取并带行号；首行超出 maxBytes 时仍完整返回该行且不提示截断", async () => {
    const small = await readTool.execute({ path: "hello.txt", maxBytes: 10 });
    assert.equal(small, "1\tHello LinCode!");

    const multi = createReadFileTool({ rootDir: workDir, maxReadBytes: 16 });
    await writeFile(join(workDir, "multi.txt"), "aaaa\nbbbb\ncccc", "utf-8");
    const cut = await multi.execute({ path: "multi.txt" });
    assert.match(cut, /^1\taaaa\n2\tbbbb\n/);
    assert.match(cut, /已截断：显示第 1-2 行，文件共 3 行/);
    assert.match(cut, /offset=3/);
  });

  await t.test("read_file 按行分页：offset/limit 读取指定行段，越界与参数非法时给出明确提示", async () => {
    const pagedTool = createReadFileTool({ rootDir: workDir, maxLines: 3, maxReadBytes: 4096 });
    await writeFile(join(workDir, "lines.txt"), "l1\nl2\nl3\nl4\nl5\n", "utf-8");

    const firstPage = await pagedTool.execute({ path: "lines.txt" });
    assert.match(firstPage, /^1\tl1\n2\tl2\n3\tl3\n/);
    assert.match(firstPage, /显示第 1-3 行，文件共 5 行/);
    assert.match(firstPage, /offset=4/);

    const tail = await pagedTool.execute({ path: "lines.txt", offset: 4 });
    assert.equal(tail, "4\tl4\n5\tl5");

    const middle = await pagedTool.execute({ path: "lines.txt", offset: 2, limit: 1 });
    assert.equal(middle, "2\tl2");

    assert.match(
      await pagedTool.execute({ path: "lines.txt", offset: 99 }),
      /起始行 99 超出文件范围：文件共 5 行/
    );
    await assert.rejects(() => pagedTool.execute({ path: "lines.txt", offset: 0 }), /offset/);
    await assert.rejects(() => pagedTool.execute({ path: "lines.txt", limit: 0 }), /limit/);
    await assert.rejects(() => pagedTool.execute({ path: "lines.txt", lines: 5 }), /未知字段/);
  });

  await t.test("read_file 兼容 CRLF 与超长行，拒绝二进制文件", async () => {
    await writeFile(join(workDir, "crlf.txt"), "a\r\nb\r\n", "utf-8");
    assert.equal(await readTool.execute({ path: "crlf.txt" }), "1\ta\n2\tb");

    await writeFile(join(workDir, "long.txt"), `${"x".repeat(2500)}\nend`, "utf-8");
    const longOut = await createReadFileTool({ rootDir: workDir }).execute({ path: "long.txt" });
    assert.match(longOut, /该行共 2500 个字符，已截断/);
    assert.match(longOut, /2\tend/);

    await writeFile(join(workDir, "blob.bin"), Buffer.from([0x50, 0x4b, 0x00, 0x01]));
    await assert.rejects(() => readTool.execute({ path: "blob.bin" }), /二进制内容/);
  });

  await t.test("安全防御：拒绝 ../ 越界、绝对路径越界与读取 .env", async () => {
    await assert.rejects(() => readTool.execute({ path: "../outside.txt" }), /超出允许的工作目录/);
    await assert.rejects(() => listTool.execute({ path: ".." }), /超出允许的工作目录/);
    await assert.rejects(() => readTool.execute({ path: tmpdir() }), /超出允许的工作目录/);
    await assert.rejects(() => readTool.execute({ path: ".env" }), /禁止访问敏感路径/);
  });

  await t.test("单次工具超时：在插件化 Agent 循环中转为结构化错误并继续", async () => {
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

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      {
        plugin: {
          id: "test-model",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, provider);
          }
        }
      },
      {
        plugin: {
          id: "test-policy",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [PolicyServiceKey],
          activate(ctx) {
            ctx.provide(PolicyServiceKey, {
              async evaluate() {
                return { decision: "allow" };
              }
            });
          }
        }
      },
      { plugin: createToolsPlugin() as PluginDefinition<unknown>, config: { toolTimeoutMs: 30 } },
      {
        plugin: {
          id: "test-slow-tool",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          requires: [ToolRegistryKey],
          activate(ctx) {
            ctx.onDispose(ctx.get(ToolRegistryKey).register(slowTool));
          }
        }
      },
      { plugin: createMemorySessionPlugin() as PluginDefinition<unknown>, config: { systemPrompt: "" } },
      { plugin: createBasicContextPlugin() as PluginDefinition<unknown>, config: {} },
      { plugin: createAgentLoopPlugin() as PluginDefinition<unknown>, config: { rootDir: workDir } }
    ]);

    try {
      const runner = runtime.getService(AgentRunnerKey);
      const session = runtime.getService(SessionServiceKey);
      const res = await runner.runTurn("执行慢工具");

      assert.equal(res.status, "completed");
      assert.equal(res.reply, "工具超时，已终止该操作。");
      const toolMsg = session.getHistory().find((m) => m.role === "tool");
      assert.match(toolMsg?.content ?? "", /超时/);
    } finally {
      await runtime.shutdown();
    }
  });

  await t.test("允许工作区内 ..meta.json 等双点开头文件名，且大小写不敏感拦截 .GIT/config", async () => {
    await writeFile(join(workDir, "..meta.json"), '{"ok":true}', "utf-8");
    const metaOut = await readTool.execute({ path: "..meta.json" });
    assert.match(metaOut, /"ok":true/);

    await mkdir(join(workDir, ".GIT"), { recursive: true });
    await writeFile(join(workDir, ".GIT", "config"), "[core]", "utf-8");
    await assert.rejects(() => readTool.execute({ path: ".GIT/config" }), /敏感路径/);
  });

  await t.test("read_image 支持 PNG 魔数/尺寸解析、base64 多模态返回与扩展名错配拦截", async () => {
    const png = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x10, // width = 16
      0x00, 0x00, 0x00, 0x08  // height = 8
    ]);
    assert.equal(sniffImageMediaType(png), "image/png");
    assert.deepEqual(parseImageDimensions(png, "image/png"), { width: 16, height: 8 });

    await writeFile(join(workDir, "sample.png"), png);
    await writeFile(join(workDir, "wrong.jpg"), png);
    const imgTool = createReadImageTool({ rootDir: workDir });
    const rich = await imgTool.executeRich!({ path: "sample.png" });
    assert.match(rich.output, /image\/png, 16x8 px, 24 bytes/);
    assert.equal(rich.contentParts?.[0]?.type, "image");
    if (rich.contentParts?.[0]?.type === "image") {
      const source = rich.contentParts[0].source;
      assert.equal(source.type, "base64");
      if (source.type === "base64") {
        assert.equal(source.mediaType, "image/png");
        assert.equal(source.data, png.toString("base64"));
      }
    }

    await assert.rejects(() => imgTool.executeRich!({ path: "wrong.jpg" }), /实际内容为 image\/png/);
  });
});
