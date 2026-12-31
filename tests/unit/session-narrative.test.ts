/**
 * LinCode - 会话叙事契约单元测试：
 * 1. ToolProgress 节流与去重；
 * 2. ToolPresentation 解析与兜底错误摘要（下游异常隔离）；
 * 3. TaskPlan 历史重建（忽略失败/取消的 update_plan，取最后一次成功快照）；
 * 4. JSONL store 对 message.phase 的合法性与兼容性校验。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createThrottledToolProgressEmitter,
  reportToolProgress,
  toolProgressContext
} from "../../src/runtime/tool-progress.ts";
import {
  resolveToolEndDisplay,
  resolveToolStartDisplay
} from "../../src/runtime/tool-presentation.ts";
import { reconstructTaskPlanFromMessages } from "../../src/storage/task-plan-reconstruct.ts";
import { JsonlSessionStore } from "../../src/storage/jsonl-store.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createTaskPlanPlugin } from "../../src/plugins/task-plan.ts";
import { SessionServiceKey, TaskPlanServiceKey } from "../../src/contracts/services.ts";
import type { ToolDefinition } from "../../src/contracts/tool.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";

test("tool-progress: AsyncLocalStorage 上下文隔离、节流与去重", () => {
  const received: Array<{ stage?: string | undefined; message: string; percent?: number | undefined }> = [];
  const emitter = createThrottledToolProgressEmitter((u) => received.push(u), 500);

  // 上下文外调用应静默忽略
  reportToolProgress({ message: "outside" });
  assert.equal(received.length, 0);

  toolProgressContext.run(emitter, () => {
    reportToolProgress({ stage: "布局", message: "正在读取网表", percent: 10 });
    // 相同内容去重
    reportToolProgress({ stage: "布局", message: "正在读取网表", percent: 10 });
    // 同阶段高频节流
    reportToolProgress({ stage: "布局", message: "正在试排 2/10", percent: 20 });
    // 阶段切换立即放行
    reportToolProgress({ stage: "校验", message: "执行 DRC", percent: 80 });
    // percent === 100 立即放行
    reportToolProgress({ stage: "校验", message: "已完成", percent: 100 });
  });

  assert.equal(received.length, 3);
  assert.equal(received[0]?.stage, "布局");
  assert.equal(received[1]?.stage, "校验");
  assert.equal(received[2]?.percent, 100);
});

test("tool-presentation: 声明式钩子、异常隔离与失败单行摘要兜底", () => {
  const workflowTool: ToolDefinition = {
    name: "eda_design_workflow",
    description: "test",
    parameters: { type: "object", properties: {} },
    metadata: {
      presentation: {
        visibility: "primary",
        category: "workflow",
        label: "设计工作流",
        formatStart(args) {
          return {
            title: "布局布线预检",
            subtitle: `Rev ${String(args["revision"] ?? 1)}`,
            detailBlocks: [{ label: "派发指令", content: String(args["direction"] ?? ""), defaultCollapsed: true }]
          };
        },
        formatEnd(_args, res) {
          return res.ok ? { summary: "预检通过" } : undefined;
        }
      }
    },
    async execute() {
      return "ok";
    }
  };

  const start = resolveToolStartDisplay(
    workflowTool,
    workflowTool.name,
    JSON.stringify({ revision: 3, direction: "紧凑双层板" })
  );
  assert.equal(start.visibility, "primary");
  assert.equal(start.category, "workflow");
  assert.equal(start.display?.title, "布局布线预检");
  assert.equal(start.display?.subtitle, "Rev 3");
  assert.equal(start.display?.detailBlocks?.[0]?.defaultCollapsed, true);

  const endErr = resolveToolEndDisplay(
    workflowTool,
    workflowTool.name,
    "{}",
    {
      callId: "c1",
      toolName: workflowTool.name,
      ok: false,
      output: "PRE009 铜皮间距不足\n更多堆栈信息"
    },
    "PRE009 铜皮间距不足\n更多堆栈信息"
  );
  assert.equal(endErr.errorSummary, "PRE009 铜皮间距不足");
  assert.equal(endErr.display?.summary, "PRE009 铜皮间距不足");

  // formatStart 抛错不应中断调用
  const brokenTool: ToolDefinition = {
    name: "broken_tool",
    description: "broken",
    parameters: { type: "object", properties: {} },
    metadata: {
      presentation: {
        label: "坏工具",
        formatStart() {
          throw new Error("boom");
        }
      }
    },
    async execute() {
      return "";
    }
  };
  const safeStart = resolveToolStartDisplay(brokenTool, brokenTool.name, "{}");
  assert.equal(safeStart.display?.title, "坏工具");

  // 内置管道工具默认 plumbing
  const plumbing = resolveToolStartDisplay(undefined, "discover_tools", "{}");
  assert.equal(plumbing.visibility, "plumbing");
});

test("task-plan-reconstruct: 从历史还原最后一次成功的 update_plan", () => {
  const messages: ChatMessage[] = [
    { role: "user", content: "做一个呼吸灯板" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "u1",
          name: "update_plan",
          rawArguments: JSON.stringify({
            goal: "555 呼吸灯",
            steps: [
              { title: "需求分析", status: "done" },
              { title: "原理图设计", status: "in_progress" }
            ]
          })
        }
      ]
    },
    { role: "tool", toolCallId: "u1", toolName: "update_plan", toolStatus: "completed", content: "已更新任务规划" },
    {
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "u2",
          name: "update_plan",
          rawArguments: JSON.stringify({
            steps: [{ title: "错误覆盖", status: "done" }]
          })
        }
      ]
    },
    { role: "tool", toolCallId: "u2", toolName: "update_plan", toolStatus: "error", content: "参数校验失败" }
  ];

  const rebuilt = reconstructTaskPlanFromMessages(messages);
  assert.ok(rebuilt);
  assert.equal(rebuilt.goal, "555 呼吸灯");
  assert.equal(rebuilt.steps.length, 2);
  assert.equal(rebuilt.steps[0]?.status, "done");
  assert.equal(rebuilt.steps[1]?.title, "原理图设计");
});

test("jsonl-store: message.phase 合法往返持久化、旧格式兼容与非法值拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-phase-"));
  try {
    const store = new JsonlSessionStore(dir, "s1");
    await store.recover();
    await store.appendMessage({ role: "user", content: "hi" });
    await store.appendMessage({ role: "assistant", content: "正在查文件", phase: "commentary" });
    await store.appendMessage({ role: "assistant", content: "已完成", phase: "final_answer" });
    await store.appendMessage({ role: "assistant", content: "无阶段旧消息" });

    const reloaded = new JsonlSessionStore(dir, "s1");
    const report = await reloaded.recover();
    assert.equal(report.messages[1]?.phase, "commentary");
    assert.equal(report.messages[2]?.phase, "final_answer");
    assert.equal(report.messages[3]?.phase, undefined);

    const badEvent = JSON.stringify({
      formatVersion: 1,
      seq: 1,
      sessionId: "s2",
      type: "message",
      timestamp: new Date().toISOString(),
      message: { role: "assistant", content: "bad", phase: "invalid" }
    });
    await writeFile(join(dir, "s2.jsonl"), `${badEvent}\n`, "utf-8");
    const badStore = new JsonlSessionStore(dir, "s2");
    await assert.rejects(() => badStore.recover(), /事件 message\.phase 格式非法/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task-plan: clearPlan() 后不会被 ensurePlanHydrated() 从历史重新拉起", async () => {
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  try {
    await runtime.startAll([
      { plugin: createMemorySessionPlugin() },
      { plugin: createTaskPlanPlugin() }
    ]);

    const session = runtime.getService(SessionServiceKey);
    const taskPlan = runtime.getService(TaskPlanServiceKey);

    session.append({
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "u1",
          name: "update_plan",
          rawArguments: JSON.stringify({
            goal: "历史规划",
            steps: [
              { title: "步骤一", status: "done" },
              { title: "步骤二", status: "in_progress" }
            ]
          })
        }
      ]
    });
    session.append({
      role: "tool",
      toolCallId: "u1",
      toolName: "update_plan",
      toolStatus: "completed",
      content: "已更新任务规划"
    });

    const hydrated = taskPlan.getPlan();
    assert.equal(hydrated.steps.length, 2);
    assert.equal(hydrated.goal, "历史规划");

    taskPlan.clearPlan();
    assert.equal(taskPlan.getPlan().steps.length, 0);

    taskPlan.setPlan("新目标", [{ id: "1", title: "新步骤", status: "in_progress" }]);
    const updated = taskPlan.getPlan();
    assert.equal(updated.goal, "新目标");
    assert.equal(updated.steps.length, 1);
    assert.equal(updated.steps[0]?.title, "新步骤");
  } finally {
    await runtime.shutdown();
  }
});
