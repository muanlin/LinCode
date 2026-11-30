import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TrajectoryRecorder,
  buildTrajectoryFromHistory
} from "../../src/plugins/cli-tui/trajectory.ts";
import { handleSlashCommandAsync } from "../../src/plugins/cli-tui/commands.ts";
import { TuiRenderer } from "../../src/plugins/cli-tui/renderer.ts";
import type { DialogService, ModalSpec, SessionService, ToolRegistry } from "../../src/contracts/services.ts";
import type { ModelProvider } from "../../src/contracts/model.ts";

describe("执行轨迹采集与视图 (Trajectory)", () => {
  it("TrajectoryRecorder 完整记录 Prompt、工具调用、审批决策与分叉复制", () => {
    const rec = new TrajectoryRecorder();

    rec.onTurnStart("s1", "查看 package.json");
    rec.onStepStart("s1", 1);
    rec.onPromptBuilt("s1", {
      step: 1,
      messageCount: 3,
      systemPrompts: ["Build 模式提示"],
      toolNames: ["read_file", "run_command"]
    });
    rec.onToolStart("s1", {
      callId: "c1",
      name: "read_file",
      rawArguments: '{"path":"package.json"}'
    });
    rec.onPolicyDecision("s1", {
      toolName: "read_file",
      mode: "build",
      permissionMode: "auto-safe",
      decision: "allow"
    });
    rec.onToolEnd("s1", {
      callId: "c1",
      ok: true,
      outputPreview: '{"name":"lincode"}'
    });
    rec.onStepEnd("s1", {
      step: 1,
      replyPreview: "已读取 package.json",
      usage: { promptTokens: 120, completionTokens: 35, totalTokens: 155 }
    });
    rec.onTurnEnd("s1", "completed");

    const turns = rec.getTurns("s1");
    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.status, "completed");
    assert.equal(turns[0]?.steps.length, 1);
    assert.equal(turns[0]?.steps[0]?.promptInfo?.messageCount, 3);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.policy?.decision, "allow");
    assert.equal(turns[0]?.steps[0]?.usage?.promptTokens, 120);

    // 分叉复制后独立演化
    rec.forkSession("s1", "s1-fork");
    rec.clearSession("s1");
    assert.equal(rec.getTurns("s1").length, 0);
    assert.equal(rec.getTurns("s1-fork").length, 1);
  });

  it("buildTrajectoryFromHistory 能从持久化消息重建基础轨迹", () => {
    const turns = buildTrajectoryFromHistory([
      { role: "system", content: "sys" },
      { role: "user", content: "搜索代码" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "t1", name: "grep", rawArguments: '{"pattern":"foo"}' }]
      },
      { role: "tool", toolCallId: "t1", content: "src/a.ts:1" },
      { role: "assistant", content: "找到 1 处匹配" }
    ]);

    assert.equal(turns.length, 1);
    assert.equal(turns[0]?.source, "history");
    assert.equal(turns[0]?.steps.length, 2);
    assert.equal(turns[0]?.steps[0]?.tools[0]?.name, "grep");
    assert.equal(turns[0]?.steps[0]?.tools[0]?.ok, true);
  });

  it("/trajectory 在弹窗与纯文本模式下均可正常呈现", async () => {
    const rec = new TrajectoryRecorder();
    rec.onTurnStart("ses_1", "测试轨迹命令");
    rec.onStepStart("ses_1", 1);
    rec.onPromptBuilt("ses_1", {
      step: 1,
      messageCount: 2,
      systemPrompts: ["system prompt"],
      toolNames: ["read_file"]
    });
    rec.onStepEnd("ses_1", { step: 1, replyPreview: "完成" });
    rec.onTurnEnd("ses_1", "completed");

    const openedModals: ModalSpec[] = [];
    const dialog: DialogService = {
      openModal: (spec) => openedModals.push(spec),
      pushModal: (spec) => openedModals.push(spec),
      updateModal: () => {},
      closeModal: () => {},
      isModalOpen: () => openedModals.length > 0
    };

    const output: string[] = [];
    const renderer = new TuiRenderer(
      { isTTY: false, columns: 80, rows: 24, write: (t) => output.push(t) },
      false
    );
    const session: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {},
      getSessionId: () => "ses_1"
    };
    const model: ModelProvider = {
      name: "mock",
      async complete() {
        return { content: "", finishReason: "stop" };
      }
    };
    const tools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };

    // 弹窗模式 + 钻取详情
    await handleSlashCommandAsync("/trajectory", {
      renderer,
      model,
      tools,
      session,
      dialog,
      trajectory: rec,
      cwd: process.cwd()
    });
    assert.equal(openedModals.length, 1);
    assert.match(openedModals[0]!.title, /执行轨迹/);
    const firstItem = openedModals[0]!.items?.[0];
    assert.ok(firstItem);
    await openedModals[0]!.onSelect?.(firstItem);
    assert.equal(openedModals.length, 2);
    assert.ok(openedModals[1]!.lines?.some((l) => l.includes("提示词 (Prompt)")));

    // 纯文本模式
    await handleSlashCommandAsync("/trace", {
      renderer,
      model,
      tools,
      session,
      trajectory: rec,
      cwd: process.cwd()
    });
    assert.ok(output.join("").includes("执行轨迹 [ses_1]"));
  });
});
