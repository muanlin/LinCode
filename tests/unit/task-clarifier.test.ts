/**
 * 提问引导插件 (task-clarifier) 确定性单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createAgentInstructionRegistryPlugin } from "../../src/plugins/agent-instructions.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createTaskClarifierPlugin } from "../../src/plugins/task-clarifier/index.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  ModelProviderKey,
  SessionServiceKey,
  TaskClarifierServiceKey,
  type QuestionUiEvent
} from "../../src/contracts/services.ts";
import type { ModelProvider, ModelRequest, ModelResponse } from "../../src/contracts/model.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "lincode-clarifier-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function createScriptedModel(handler: (req: ModelRequest, callIndex: number) => ModelResponse): {
  provider: ModelProvider;
  calls: ModelRequest[];
} {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    name: "scripted-test-model",
    async complete(req) {
      calls.push(req);
      return handler(req, calls.length - 1);
    }
  };
  return { provider, calls };
}

async function setupRuntime(
  rootDir: string,
  model: ModelProvider,
  options: {
    clarifierConfig?: Record<string, unknown>;
    onQuestion?: (ev: QuestionUiEvent) => void;
  } = {}
): Promise<PluginRuntime> {
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  await runtime.startAll([
    {
      plugin: {
        id: "test-model",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [ModelProviderKey],
        activate(ctx) {
          ctx.provide(ModelProviderKey, model);
          if (options.onQuestion) {
            ctx.on<QuestionUiEvent>("ui:question:request", options.onQuestion);
          }
        }
      }
    },
    { plugin: createMemorySessionPlugin() },
    { plugin: createReadOnlyPolicyPlugin() },
    { plugin: createToolsPlugin() },
    { plugin: createBasicContextPlugin() },
    { plugin: createAgentInstructionRegistryPlugin() },
    { plugin: createCommandsPlugin() },
    { plugin: createAgentLoopPlugin(), config: { rootDir, workspaceRules: false } },
    {
      plugin: createTaskClarifierPlugin(),
      config: {
        rootDir,
        workspaceStateDir: ".lincode",
        mode: "smart",
        confirmBrief: true,
        ...options.clarifierConfig
      }
    }
  ]);
  return runtime;
}

test("task-clarifier: 简单任务、问候与延续指令零额外模型调用", async () => {
  await withTempDir(async (dir) => {
    const { provider, calls } = createScriptedModel(() => ({ content: "ok", finishReason: "stop" }));
    const runtime = await setupRuntime(dir, provider);
    try {
      const runner = runtime.getService(AgentRunnerKey);
      for (const input of ["你好", "继续", "读取 package.json", "git status"]) {
        const res = await runner.runTurn(input);
        assert.equal(res.status, "completed");
      }
      assert.equal(calls.length, 4);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 无歧义需求仅做 1 次判断直接执行，不重复调用", async () => {
  await withTempDir(async (dir) => {
    const { provider, calls } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return {
          content: JSON.stringify({
            understanding: "新增登录页面表单校验",
            needClarify: false,
            reason: "目标与范围明确",
            highValueGaps: [],
            questions: []
          }),
          finishReason: "stop"
        };
      }
      return { content: "已完成实现", finishReason: "stop" };
    });
    let uiAsked = false;
    const runtime = await setupRuntime(dir, provider, {
      onQuestion(ev) {
        uiAsked = true;
        ev.claim?.();
        ev.respond(null);
      }
    });
    try {
      const res = await runtime.getService(AgentRunnerKey).runTurn("帮我实现一个新的用户注册模块并写单测");
      assert.equal(res.status, "completed");
      assert.equal(uiAsked, false);
      assert.equal(calls.length, 2);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 高价值缺口集中提问 -> 本地合成简报 -> 注入上下文与安全说明", async () => {
  await withTempDir(async (dir) => {
    let analyzeCalls = 0;
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        analyzeCalls += 1;
        return {
          content: JSON.stringify({
            understanding: "开发数据导出功能",
            needClarify: true,
            reason: "缺少交付物格式与验收标准",
            highValueGaps: ["deliverable", "acceptance"],
            draftGoal: "实现数据导出功能",
            draftDeliverable: "CSV 或 JSON 导出模块",
            defaultAssumptions: ["默认导出 UTF-8 CSV"],
            questions: [
              {
                header: "交付物",
                question: "导出格式需要支持哪些？",
                multiple: true,
                options: [{ label: "CSV" }, { label: "JSON" }]
              },
              {
                header: "验收标准",
                question: "验收重点是什么？",
                multiple: false,
                options: [{ label: "通过单元测试" }, { label: "附带 CLI 示例" }]
              }
            ]
          }),
          finishReason: "stop"
        };
      }
      const allSystems = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      assert.match(allSystems, /当前会话已确认任务简报 v1/);
      assert.match(allSystems, /CSV、JSON/);
      assert.match(allSystems, /不构成文件写入、删除或命令执行的预授权/);
      return { content: "已按简报执行", finishReason: "stop" };
    });

    let promptCount = 0;
    const runtime = await setupRuntime(dir, provider, {
      onQuestion(ev) {
        ev.claim?.();
        promptCount += 1;
        if (promptCount === 1) {
          ev.respond([["CSV", "JSON"], ["通过单元测试"], ["确认并生成任务简报"]]);
        } else {
          ev.respond([["确认并开始执行"]]);
        }
      }
    });
    try {
      const res = await runtime.getService(AgentRunnerKey).runTurn("帮我做个数据导出功能");
      assert.equal(res.status, "completed");
      assert.equal(analyzeCalls, 1);
      assert.equal(promptCount, 2);

      const brief = runtime.getService(TaskClarifierServiceKey).getBrief();
      assert.ok(brief);
      assert.equal(brief.version, 1);
      assert.equal(brief.confirmedByUser, true);
      assert.equal(brief.deliverable, "CSV、JSON");
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 用户跳过、采用合理假设与取消均正确生效", async () => {
  await withTempDir(async (dir) => {
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return {
          content: JSON.stringify({
            understanding: "搭建监控服务",
            needClarify: true,
            draftGoal: "搭建轻量监控服务",
            draftDeliverable: "HTTP 服务",
            defaultAssumptions: ["仅监听 127.0.0.1"],
            questions: [
              { header: "目标", question: "监控对象是什么？", options: [{ label: "API" }, { label: "进程" }] }
            ]
          }),
          finishReason: "stop"
        };
      }
      return { content: "main-reply", finishReason: "stop" };
    });

    // 1. 取消
    const rCancel = await setupRuntime(dir, provider, {
      onQuestion(ev) {
        ev.claim?.();
        ev.respond(null);
      }
    });
    try {
      const res = await rCancel.getService(AgentRunnerKey).runTurn("帮我做个监控服务");
      assert.equal(res.status, "cancelled");
      assert.equal(rCancel.getService(SessionServiceKey).getHistory().filter((m) => m.role === "user").length, 0);
    } finally {
      await rCancel.shutdown();
    }

    // 2. 跳过
    const rSkip = await setupRuntime(dir, provider, {
      onQuestion(ev) {
        ev.claim?.();
        ev.respond([["API"], ["跳过本次澄清"]]);
      }
    });
    try {
      const res = await rSkip.getService(AgentRunnerKey).runTurn("帮我做个监控服务", undefined, { sessionId: "skip-session" });
      assert.equal(res.status, "completed");
      assert.equal(rSkip.getService(TaskClarifierServiceKey).getBrief("skip-session"), undefined);
    } finally {
      await rSkip.shutdown();
    }

    // 3. 采用合理假设
    const rAssume = await setupRuntime(dir, provider, {
      onQuestion(ev) {
        ev.claim?.();
        ev.respond([[], ["采用合理假设直接执行"]]);
      }
    });
    try {
      const res = await rAssume.getService(AgentRunnerKey).runTurn("帮我做个监控服务", undefined, { sessionId: "assume-session" });
      assert.equal(res.status, "completed");
      const brief = rAssume.getService(TaskClarifierServiceKey).getBrief("assume-session");
      assert.ok(brief);
      assert.equal(brief.source, "assumptions");
      assert.deepEqual(brief.assumptions, ["仅监听 127.0.0.1"]);
    } finally {
      await rAssume.shutdown();
    }
  });
});

test("task-clarifier: 模型分析失败时 smart 模式优雅放行不阻塞", async () => {
  await withTempDir(async (dir) => {
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        throw new Error("模拟分析超时");
      }
      return { content: "正常运行", finishReason: "stop" };
    });
    const runtime = await setupRuntime(dir, provider);
    try {
      const res = await runtime.getService(AgentRunnerKey).runTurn("帮我重构一下报告生成模块");
      assert.equal(res.status, "completed");
      assert.equal(res.reply, "正常运行");
      assert.equal(runtime.getService(TaskClarifierServiceKey).getBrief(), undefined);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 会话隔离、后续改口增量更新与卸载无残留", async () => {
  await withTempDir(async (dir) => {
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return {
          content: JSON.stringify({
            understanding: "生成报表",
            needClarify: true,
            draftGoal: "生成月度报表",
            draftDeliverable: "Markdown",
            questions: [
              { header: "交付物", question: "输出格式？", options: [{ label: "Markdown" }, { label: "PDF" }] }
            ]
          }),
          finishReason: "stop"
        };
      }
      if (sys.includes("任务简报差异分析器")) {
        return {
          content: JSON.stringify({
            changed: true,
            diffSummary: "交付物改为 PDF",
            deliverable: "PDF"
          }),
          finishReason: "stop"
        };
      }
      return { content: "ok", finishReason: "stop" };
    });

    let step = 0;
    const runtime = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onQuestion(ev) {
        ev.claim?.();
        step += 1;
        if (step === 1) ev.respond([["Markdown"], ["确认并生成任务简报"]]);
        else ev.respond([["确认更新简报并继续"]]);
      }
    });
    try {
      const runner = runtime.getService(AgentRunnerKey);
      const clarifier = runtime.getService(TaskClarifierServiceKey);

      await runner.runTurn("帮我生成月度报表", undefined, { sessionId: "session-a" });
      assert.equal(clarifier.getBrief("session-a")?.version, 1);
      assert.equal(clarifier.getBrief("session-b"), undefined);

      await runner.runTurn("改成导出 PDF 格式", undefined, { sessionId: "session-a" });
      const v2 = clarifier.getBrief("session-a");
      assert.equal(v2?.version, 2);
      assert.equal(v2?.goal, "生成月度报表");
      assert.equal(v2?.deliverable, "PDF");

      const io = { info: () => {}, warn: () => {}, error: () => {}, raw: () => {} };
      await runtime.getService(CommandRegistryKey).execute("/clarify mode manual", dir, io);
      assert.equal(clarifier.getMode(), "manual");

      await runtime.unmount("task-clarifier");
      assert.equal(runtime.hasService(TaskClarifierServiceKey), false);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 子代理任务不触发澄清拦截", async () => {
  await withTempDir(async (dir) => {
    const { createSubagentPlugin } = await import("../../src/plugins/subagent.ts");
    const { SubagentServiceKey } = await import("../../src/contracts/services.ts");
    let analyzeCalls = 0;
    let uiAsked = false;
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) analyzeCalls += 1;
      return { content: "subagent-ok", finishReason: "stop" };
    });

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
            ctx.on<QuestionUiEvent>("ui:question:request", (ev) => {
              uiAsked = true;
              ev.claim?.();
              ev.respond(null);
            });
          }
        }
      },
      { plugin: createMemorySessionPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentInstructionRegistryPlugin() },
      { plugin: createCommandsPlugin() },
      { plugin: createAgentLoopPlugin(), config: { rootDir: dir, workspaceRules: false } },
      { plugin: createSubagentPlugin() },
      {
        plugin: createTaskClarifierPlugin(),
        config: { rootDir: dir, workspaceStateDir: ".lincode", mode: "smart" }
      }
    ]);
    try {
      const res = await runtime.getService(SubagentServiceKey).spawn({ task: "帮我设计一个复杂系统" });
      assert.equal(res.status, "completed");
      assert.equal(analyzeCalls, 0);
      assert.equal(uiAsked, false);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("task-clarifier: 重启后恢复模式与已确认任务简报", async () => {
  await withTempDir(async (dir) => {
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return {
          content: JSON.stringify({
            understanding: "生成统计报表",
            needClarify: true,
            draftGoal: "生成周报",
            draftDeliverable: "Markdown",
            questions: [
              { header: "交付物", question: "格式？", options: [{ label: "Markdown" }, { label: "JSON" }] }
            ]
          }),
          finishReason: "stop"
        };
      }
      return { content: "ok", finishReason: "stop" };
    });

    const rt1 = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onQuestion(ev) {
        ev.claim?.();
        ev.respond([["JSON"], ["确认并生成任务简报"]]);
      }
    });
    try {
      await rt1.getService(AgentRunnerKey).runTurn("帮我生成周报");
      rt1.getService(TaskClarifierServiceKey).setMode("manual");
    } finally {
      await rt1.shutdown();
    }

    const rt2 = await setupRuntime(dir, provider);
    try {
      const clarifier = rt2.getService(TaskClarifierServiceKey);
      assert.equal(clarifier.getMode(), "manual");
      const brief = clarifier.getBrief();
      assert.ok(brief);
      assert.equal(brief.version, 1);
      assert.equal(brief.deliverable, "JSON");
    } finally {
      await rt2.shutdown();
    }
  });
});

test("task-clarifier: Web 设置页状态契约、values 保存与恢复默认", async () => {
  await withTempDir(async (dir) => {
    const { createWebUiPlugin } = await import("../../src/plugins/web-ui.ts");
    const { WebServerServiceKey } = await import("../../src/contracts/services.ts");
    const { provider } = createScriptedModel(() => ({ content: "ok", finishReason: "stop" }));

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
      { plugin: createMemorySessionPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentInstructionRegistryPlugin() },
      { plugin: createCommandsPlugin() },
      { plugin: createAgentLoopPlugin(), config: { rootDir: dir, workspaceRules: false } },
      { plugin: createWebUiPlugin(), config: { host: "127.0.0.1", port: 0, cwd: dir } },
      { plugin: createTaskClarifierPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode" } }
    ]);
    try {
      const web = runtime.getService(WebServerServiceKey);
      const { url } = web.getInfo();
      const headers = {
        Authorization: `Bearer ${web.getAuthToken()}`,
        "Content-Type": "application/json"
      };

      const stRes = await fetch(`${url}api/plugins/task-clarifier/state`, { headers });
      assert.equal(stRes.status, 200);
      const st = (await stRes.json()) as Record<string, unknown>;
      assert.equal(st["ok"], true);
      assert.equal(st["mode"], "smart");
      assert.deepEqual(st["values"], { mode: "smart" });
      assert.equal(st["statusBadge"], "智能模式");

      const saveRes = await fetch(`${url}api/plugins/task-clarifier/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ values: { mode: "manual" } })
      });
      assert.equal(saveRes.status, 200);
      const saved = (await saveRes.json()) as Record<string, unknown>;
      assert.equal(saved["ok"], true);
      assert.equal(saved["mode"], "manual");
      assert.deepEqual((saved["state"] as Record<string, unknown>)["values"], { mode: "manual" });

      const resetRes = await fetch(`${url}api/plugins/task-clarifier/reset`, {
        method: "POST",
        headers,
        body: JSON.stringify({})
      });
      assert.equal(resetRes.status, 200);
      const reset = (await resetRes.json()) as Record<string, unknown>;
      assert.equal(reset["ok"], true);
      assert.equal(reset["mode"], "smart");
      assert.deepEqual(reset["values"], { mode: "smart" });
    } finally {
      await runtime.shutdown();
    }
  });
});
