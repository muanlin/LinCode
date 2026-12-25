/**
 * 回合级文件快照 (/undo /redo) 与 CLI 快捷子命令单元测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractMutatedPathsFromToolArgs,
  TurnSnapshotManager
} from "../../src/storage/turn-snapshot.ts";
import { PLUGIN_API_VERSION, type PluginContext } from "../../src/contracts/plugin.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import { CommandRegistryKey, SessionServiceKey } from "../../src/contracts/services.ts";
import { parseBootstrapCliArgs } from "../../src/config/cli-args.ts";

describe("回合级文件快照 (/undo /redo) 与 CLI 快捷子命令", () => {
  it("extractMutatedPathsFromToolArgs 仅提取文件写入/编辑/删除工具路径", () => {
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("write_file", JSON.stringify({ path: "./src/a.ts" })),
      ["src/a.ts"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("edit_file", JSON.stringify({ file_path: "src\\b.ts" })),
      ["src/b.ts"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("delete_file", JSON.stringify({ paths: ["a.txt", "b.txt"] })),
      ["a.txt", "b.txt"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("delete_path", JSON.stringify({ paths: ["tmp/c.txt"] })),
      ["tmp/c.txt"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("export_document", JSON.stringify({ path: "out/report.docx" })),
      ["out/report.docx"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs(
        "move_file",
        JSON.stringify({ items: [{ path: "a.txt", targetPath: "b.txt" }] })
      ),
      ["a.txt", "b.txt"]
    );
    assert.deepEqual(
      extractMutatedPathsFromToolArgs("read_file", JSON.stringify({ path: "src/a.ts" })),
      []
    );
    assert.deepEqual(extractMutatedPathsFromToolArgs("write_file", "{bad json"), []);
  });

  it("TurnSnapshotManager 支持新建/修改/删除文件的精确回滚 (undo) 与重做 (redo)", async () => {
    const ws = await mkdtemp(join(tmpdir(), "lincode-snap-"));
    try {
      const existingFile = join(ws, "hello.txt");
      const createdFile = join(ws, "new.txt");
      const deletedFile = join(ws, "old.txt");
      await writeFile(existingFile, "v1", "utf-8");
      await writeFile(deletedFile, "to-delete", "utf-8");

      const mgr = new TurnSnapshotManager({ workspaceDir: ws });
      mgr.beginTurn("重构三个文件", 0);
      await mgr.captureFileBefore("hello.txt");
      await mgr.captureFileBefore("new.txt");
      await mgr.captureFileBefore("old.txt");

      // 模拟工具执行文件变更
      await writeFile(existingFile, "v2", "utf-8");
      await writeFile(createdFile, "brand-new", "utf-8");
      await rm(deletedFile);

      const entry = await mgr.commitTurn([
        { role: "user", content: "重构三个文件" },
        { role: "assistant", content: "已完成" }
      ]);
      assert.ok(entry);
      assert.equal(entry.files.length, 3);

      // Undo：恢复 hello.txt 为 v1、恢复 old.txt、删除新建的 new.txt
      const undoRes = await mgr.undo();
      assert.ok(undoRes);
      assert.equal(await readFile(existingFile, "utf-8"), "v1");
      assert.equal(await readFile(deletedFile, "utf-8"), "to-delete");
      await assert.rejects(() => stat(createdFile));

      // Redo：重应用所有变更
      const redoRes = await mgr.redo();
      assert.ok(redoRes);
      assert.equal(await readFile(existingFile, "utf-8"), "v2");
      assert.equal(await readFile(createdFile, "utf-8"), "brand-new");
      await assert.rejects(() => stat(deletedFile));
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("task-plan 插件集成 /undo、/undo list、/undo --files 与 /redo 命令", async () => {
    const ws = await mkdtemp(join(tmpdir(), "lincode-undo-cmd-"));
    const runtime = new PluginRuntime();
    try {
      const targetFile = join(ws, "demo.txt");
      await writeFile(targetFile, "initial", "utf-8");

      let busCtx: PluginContext | undefined;
      await runtime.startAll([
        { plugin: createMemorySessionPlugin() },
        { plugin: createCommandsPlugin() },
        { plugin: createTaskPlanPlugin(ws) },
        {
          plugin: {
            id: "test-driver",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            activate(ctx) {
              busCtx = ctx;
            }
          }
        }
      ]);

      assert.ok(busCtx);
      const session = runtime.getService(SessionServiceKey);
      const commands = runtime.getService(CommandRegistryKey);

      let restoredEvents = 0;
      busCtx.on("session:restored", () => {
        restoredEvents += 1;
      });

      // 模拟第 1 轮修改文件
      await busCtx.emit("agent:turn:start", { userInput: "把 demo.txt 改为 modified" });
      await busCtx.emit("agent:tool:start", {
        callId: "c1",
        name: "write_file",
        rawArguments: JSON.stringify({ path: "demo.txt", content: "modified" })
      });
      await writeFile(targetFile, "modified", "utf-8");
      session.append({ role: "user", content: "把 demo.txt 改为 modified" });
      session.append({ role: "assistant", content: "已修改" });
      await busCtx.emit("agent:turn:end", { status: "completed", steps: 1, toolCallsExecuted: 1 });

      const logs: string[] = [];
      const io = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(`WARN:${m}`),
        error: (m: string) => logs.push(`ERR:${m}`),
        raw: (m: string) => logs.push(m)
      };

      // /undo list
      await commands.execute("/undo list", ws, io);
      assert.ok(logs.some((l) => l.includes("demo.txt")));

      // /undo 同时回滚文件与对话历史（保留初始 system 消息）
      await commands.execute("/undo", ws, io);
      assert.equal(await readFile(targetFile, "utf-8"), "initial");
      assert.equal(session.getHistory().length, 1);
      assert.equal(restoredEvents, 1);

      // /redo 恢复文件与对话历史
      await commands.execute("/redo", ws, io);
      assert.equal(await readFile(targetFile, "utf-8"), "modified");
      assert.equal(session.getHistory().length, 3);
      assert.equal(restoredEvents, 2);

      // /undo --files 仅回滚文件，保留对话记录
      await commands.execute("/undo --files", ws, io);
      assert.equal(await readFile(targetFile, "utf-8"), "initial");
      assert.equal(session.getHistory().length, 3);
    } finally {
      await runtime.shutdown();
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("parseBootstrapCliArgs 支持 web / run / update / doctor 首位快捷子命令且不破坏原有标志", () => {
    const webArgs = parseBootstrapCliArgs(["web", "--port", "4096"]);
    assert.equal(webArgs.web, true);
    assert.equal(webArgs.port, 4096);

    const runArgs = parseBootstrapCliArgs(["run", "总结", "README.md", "--json"]);
    assert.equal(runArgs.print, true);
    assert.equal(runArgs.prompt, "总结 README.md");
    assert.equal(runArgs.json, true);

    const updateArgs = parseBootstrapCliArgs(["update", "--dry-run"]);
    assert.equal(updateArgs.update, true);
    assert.equal(updateArgs.dryRun, true);

    const doctorArgs = parseBootstrapCliArgs(["doctor"]);
    assert.equal(doctorArgs.doctor, true);

    // -p web 仍应把 web 当成 prompt，而非 web 子命令
    const printWeb = parseBootstrapCliArgs(["-p", "web"]);
    assert.equal(printWeb.print, true);
    assert.equal(printWeb.web, false);
    assert.equal(printWeb.prompt, "web");
  });
});
