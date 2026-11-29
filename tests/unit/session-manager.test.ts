import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createJsonlSessionPlugin } from "../../src/plugins/storage-jsonl.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createSessionManagerPlugin } from "../../src/plugins/session-manager.ts";
import {
  CommandRegistryKey,
  SessionManagerKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { handleSlashCommandAsync } from "../../src/plugins/cli-tui/commands.ts";
import { TuiRenderer } from "../../src/plugins/cli-tui/renderer.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { ModelProviderKey } from "../../src/contracts/services.ts";

describe("官方会话管理插件 (session-manager)", () => {
  it("支持会话切换、列表、关键词查找、导出(md/json/jsonl)与删除", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-sm-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "alpha", systemPrompt: "sys" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const manager = runtime.getService(SessionManagerKey);
      const tools = runtime.getService(ToolRegistryKey);

      assert.equal(manager.getCurrentSessionId(), "alpha");
      assert.ok(tools.get("session_list"));
      assert.ok(tools.get("session_search"));
      assert.ok(tools.get("session_export"));
      assert.ok(tools.get("session_switch"));
      assert.ok(tools.get("session_delete"));

      session.append({ role: "user", content: "请帮我检查 TypeScript 插件系统" });
      session.append({ role: "assistant", content: "好的，我们正在查看 PluginRuntime。" });

      // 切换到新会话 beta
      const switched = await manager.switchSession("beta");
      assert.equal(switched.sessionId, "beta");
      assert.equal(switched.created, true);
      assert.equal(manager.getCurrentSessionId(), "beta");

      session.append({ role: "user", content: "这是另一个关于 Rust 异步的对话" });

      // 列出会话
      const list = await manager.listSessions();
      assert.equal(list.length, 2);
      assert.equal(list[0]?.sessionId, "beta");
      assert.equal(list[0]?.active, true);
      assert.ok(list.some((s) => s.sessionId === "alpha" && !s.active));

      // 查找会话
      const found = await manager.findSessions("TypeScript");
      assert.equal(found.length, 1);
      assert.equal(found[0]?.sessionId, "alpha");
      assert.ok(found[0]?.snippets.some((s) => s.includes("TypeScript")));

      // 导出 alpha 会话为 Markdown
      const mdPath = join(process.cwd(), ".lincode", "test-export-alpha.md");
      try {
        const exported = await manager.exportSession({
          sessionId: "alpha",
          format: "md",
          outputPath: mdPath
        });
        assert.equal(exported.sessionId, "alpha");
        assert.equal(exported.format, "md");
        const diskMd = await readFile(mdPath, "utf-8");
        assert.match(diskMd, /# LinCode 会话导出: alpha/);
        assert.match(diskMd, /TypeScript 插件系统/);
      } finally {
        await rm(mdPath, { force: true });
      }

      // 导出 beta 会话为 JSON（不落盘仅返回内容）
      const jsonExport = await manager.exportSession({ sessionId: "beta", format: "json" });
      const parsed = JSON.parse(jsonExport.content) as { sessionId: string; messages: unknown[] };
      assert.equal(parsed.sessionId, "beta");
      assert.ok(parsed.messages.length >= 2);

      // 拒绝删除当前活跃会话
      await assert.rejects(() => manager.deleteSession("beta"), /不能删除当前活跃会话/);

      // 删除非活跃会话 alpha
      await manager.deleteSession("alpha");
      await assert.rejects(() => stat(join(sessionDir, "alpha.jsonl")));

      const listAfterDelete = await manager.listSessions();
      assert.equal(listAfterDelete.length, 1);
      assert.equal(listAfterDelete[0]?.sessionId, "beta");
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("通过 CommandRegistry 与 cli-tui 执行 /sessions, /find-session, /switch, /session export/delete", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-sm-cmd-"));
    const sessionDir = join(dir, "sessions");
    const exportDir = join(dir, "exports");

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        {
          plugin: createMockModelPlugin(),
          config: { replies: [] }
        },
        {
          plugin: createJsonlSessionPlugin(),
          config: { dir: sessionDir, sessionId: "s1", systemPrompt: "" }
        },
        { plugin: createCommandsPlugin() },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        {
          plugin: createSessionManagerPlugin(),
          config: { dir: sessionDir, exportDir }
        }
      ]);

      const session = runtime.getService(SessionServiceKey);
      const commands = runtime.getService(CommandRegistryKey);
      const model = runtime.getService(ModelProviderKey);
      const tools = runtime.getService(ToolRegistryKey);

      session.append({ role: "user", content: "查找关键词 DeepSeekHarness" });

      const output: string[] = [];
      const renderer = new TuiRenderer(
        {
          isTTY: false,
          columns: 80,
          rows: 24,
          write: (t) => output.push(t)
        },
        false
      );

      const cmdCtx = {
        renderer,
        model,
        tools,
        session,
        commands,
        cwd: process.cwd()
      };

      await handleSlashCommandAsync("/help", cmdCtx);
      await handleSlashCommandAsync("/sessions", cmdCtx);
      await handleSlashCommandAsync("/find-session DeepSeekHarness", cmdCtx);
      await handleSlashCommandAsync("/switch s2", cmdCtx);
      await handleSlashCommandAsync("/session delete s1", cmdCtx);

      const joined = output.join("");
      assert.match(joined, /\/sessions/);
      assert.match(joined, /\/find-session/);
      assert.match(joined, /查找 'DeepSeekHarness' 命中 1 个会话/);
      assert.match(joined, /已新建并切换到会话 's2'/);
      assert.match(joined, /已删除会话 's1'/);
    } finally {
      await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
