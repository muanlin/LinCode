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
    onEmitReady?: (emit: (event: string, payload: unknown) => Promise<void>) => void;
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
          if (options.onEmitReady) {
            options.onEmitReady((event, payload) => ctx.emit(event, payload));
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

    let emitEvent!: (event: string, payload: unknown) => Promise<void>;
    const rt1 = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onEmitReady(emit) {
        emitEvent = emit;
      },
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

test("task-clarifier: 5题完整作答简报保留所有维度，半途不完整回答绝不静默确认为已完成简报", async () => {
  await withTempDir(async (dir) => {
    const analyzeJson = JSON.stringify({
      understanding: "离线整理实验数据",
      needClarify: true,
      reason: "输入格式、输出形式、验收方式缺失",
      highValueGaps: ["deliverable", "constraints", "acceptance"],
      draftGoal: "实现实验数据整理小工具",
      draftDeliverable: "整理后的输出（待定）",
      defaultAssumptions: ["仅使用本地虚构数据"],
      questions: [
        { header: "输入结构", question: "输入 JSON 数据形态是哪一种？", multiple: false, options: [{ label: "记录数组" }, { label: "嵌套对象" }] },
        { header: "输出形式", question: "整理后的输出希望是什么形式？", multiple: false, options: [{ label: "JSON 汇总报告" }, { label: "Markdown 表格" }] },
        { header: "数据规模", question: "预期数据规模与异常策略？", multiple: false, options: [{ label: "中小规模并标记异常" }] },
        { header: "约束条件", question: "有哪些开发约束？", multiple: true, options: [{ label: "零依赖" }, { label: "不联网" }] },
        { header: "验收方式", question: "希望如何验收？", multiple: false, options: [{ label: "node:test 自动化测试" }] }
      ]
    });

    // 1. 完整回答 5 题 + 确认
    let callIdx = 0;
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return { content: analyzeJson, finishReason: "stop" };
      }
      if (req.messages.some((m) => m.content.includes("task-clarifier") || m.content.includes("已确认任务简报"))) {
        const briefSys = req.messages.map((m) => m.content).join("\n");
        assert.match(briefSys, /不要重复询问已明确的问题/);
        assert.match(briefSys, /JSON 汇总报告/);
        assert.match(briefSys, /中小规模并标记异常/);
        assert.match(briefSys, /零依赖/);
      }
      return { content: "已按完整简报执行", finishReason: "stop" };
    });

    let emitEvent!: (event: string, payload: unknown) => Promise<void>;
    const rt1 = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onEmitReady(emit) {
        emitEvent = emit;
      },
      onQuestion(ev) {
        callIdx += 1;
        assert.equal(ev.request.questions.length, 5);
        ev.respond([
          ["记录数组"],
          ["JSON 汇总报告"],
          ["中小规模并标记异常"],
          ["零依赖", "不联网"],
          ["确认并生成任务简报"]
        ]);
      }
    });
    try {
      const res = await rt1.getService(AgentRunnerKey).runTurn("帮我做实验数据整理工具");
      assert.equal(res.status, "completed");
      assert.equal(callIdx, 1);
      const brief = rt1.getService(TaskClarifierServiceKey).getBrief();
      assert.ok(brief);
      assert.equal(brief.deliverable, "JSON 汇总报告");
      assert.deepEqual(brief.constraints, ["零依赖", "不联网"]);
      assert.equal(brief.answers.length, 4);
    } finally {
      await rt1.shutdown();
    }
  });

  // 2. 模拟前端误传仅第 1 题答案、其余 4 题与动作题为空 -> 补全追问后若跳过则不保存 confirmedByUser 简报
  await withTempDir(async (dir) => {
    const analyzeJson = JSON.stringify({
      understanding: "离线整理实验数据",
      needClarify: true,
      reason: "缺失关键条件",
      highValueGaps: ["deliverable", "acceptance"],
      draftGoal: "实现工具",
      draftDeliverable: "输出（待定）",
      defaultAssumptions: ["离线运行"],
      questions: [
        { header: "输入", question: "输入格式？", multiple: false, options: [{ label: "JSON" }] },
        { header: "输出", question: "输出形式？", multiple: false, options: [{ label: "报告" }] },
        { header: "验收", question: "验收方式？", multiple: false, options: [{ label: "自动化测试" }] }
      ]
    });
    let askCount = 0;
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) return { content: analyzeJson, finishReason: "stop" };
      return { content: "done", finishReason: "stop" };
    });
    const rt2 = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onQuestion(ev) {
        askCount += 1;
        if (askCount === 1) {
          ev.respond([["JSON"], [], [], []]);
        } else {
          // 补全追问中用户显式选择跳过
          assert.equal(ev.request.questions.length, 3);
          ev.respond([[], [], ["跳过本次澄清"]]);
        }
      }
    });
    try {
      const res = await rt2.getService(AgentRunnerKey).runTurn("帮我做实验数据整理工具");
      assert.equal(res.status, "completed");
      assert.equal(askCount, 2);
      assert.equal(rt2.getService(TaskClarifierServiceKey).getBrief(), undefined);
    } finally {
      await rt2.shutdown();
    }
  });
});

test("task-clarifier: 后续真实 question 回答增量更新简报版本、约束与历史，并忽略无关或取消问答", async () => {
  const { readFile } = await import("node:fs/promises");
  const { parseQuestionAnswerMessage, mergeFollowUpAnswersIntoBrief } = await import(
    "../../src/plugins/task-clarifier/brief.ts"
  );

  // 1. 解析器正反例
  assert.deepEqual(
    parseQuestionAnswerMessage("# Questions\n\n运行环境？\n纯标准库、离线运行\n\n跳过题？\n(未选择)"),
    [{ question: "运行环境？", answer: "纯标准库、离线运行" }]
  );
  assert.deepEqual(parseQuestionAnswerMessage("普通用户消息，不是提问结果"), []);
  assert.deepEqual(parseQuestionAnswerMessage("# Questions\n\n任意问题\n用户取消了提问（Esc 关闭），未提供回答。"), []);

  // 2. 无关问答（delta.changed=false）不升级版本
  const baseBrief = {
    sessionId: "s-unit",
    version: 1,
    originalRequest: "做一个工具",
    goal: "整理实验数据",
    deliverable: "JSON 报告",
    scope: [],
    constraints: [],
    acceptance: ["仅确认需求简报"],
    outOfScope: [],
    assumptions: [],
    answers: [{ question: "输出形式？", answer: "JSON 报告" }],
    source: "answers" as const,
    confirmedByUser: true,
    updatedAt: "2026-12-31T00:00:00.000Z"
  };
  assert.equal(
    mergeFollowUpAnswersIntoBrief(
      baseBrief,
      [{ question: "回复语气偏好？", answer: "简洁" }],
      { changed: false, diffSummary: "" }
    ),
    undefined
  );
  assert.equal(
    mergeFollowUpAnswersIntoBrief(baseBrief, [{ question: "回复语气偏好？", answer: "简洁" }], undefined),
    undefined
  );

  // 3. 完整运行时链路：R2 场景（v1 -> v2 -> v3 + 重启恢复 + 会话隔离）
  await withTempDir(async (dir) => {
    const analyzeJson = JSON.stringify({
      understanding: "离线整理实验数据",
      needClarify: true,
      reason: "关键维度未决",
      highValueGaps: ["deliverable", "acceptance"],
      draftGoal: "整理实验数据并输出 brief.txt",
      draftDeliverable: "JSON 报告",
      defaultAssumptions: [],
      questions: [
        { header: "输入格式", question: "实验数据主要以什么格式输入？", multiple: false, options: [{ label: "JSON / 文本日志" }] },
        { header: "输出形式", question: "整理后的结果希望以什么形式输出？", multiple: false, options: [{ label: "清洗后的表格文件、结构化报告 / JSON" }] },
        { header: "处理范围", question: "数据整理需要覆盖哪些处理步骤？", multiple: false, options: [{ label: "清洗 + 字段标准化与缺失处理" }] },
        { header: "验收方式", question: "如何验收整理结果是否符合预期？", multiple: false, options: [{ label: "仅确认需求简报" }] }
      ]
    });

    let revisionStep = 0;
    const { provider } = createScriptedModel((req) => {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      if (sys.includes("需求澄清判断器")) {
        return { content: analyzeJson, finishReason: "stop" };
      }
      if (sys.includes("任务简报差异分析器")) {
        revisionStep += 1;
        if (revisionStep === 1) {
          return {
            content: JSON.stringify({
              changed: true,
              diffSummary: "补充数据规模与离线纯标准库约束",
              addConstraints: ["小批量、无敏感信息", "纯标准库、离线运行"]
            }),
            finishReason: "stop"
          };
        }
        if (revisionStep === 2) {
          return { content: JSON.stringify({ changed: false, diffSummary: "" }), finishReason: "stop" };
        }
        // 模拟模型不可用：触发保守关键词回退
        return { content: "invalid-json", finishReason: "stop" };
      }
      return { content: "ok", finishReason: "stop" };
    });

    let emitEvent!: (event: string, payload: unknown) => Promise<void>;
    const rt1 = await setupRuntime(dir, provider, {
      clarifierConfig: { confirmBrief: false },
      onEmitReady(emit) {
        emitEvent = emit;
      },
      onQuestion(ev) {
        ev.respond([
          ["JSON / 文本日志"],
          ["清洗后的表格文件、结构化报告 / JSON"],
          ["清洗 + 字段标准化与缺失处理"],
          ["仅确认需求简报"],
          ["确认并生成任务简报"]
        ]);
      }
    });

    try {
      const runner = rt1.getService(AgentRunnerKey);
      const session = rt1.getService(SessionServiceKey);
      const clarifier = rt1.getService(TaskClarifierServiceKey);
      const sid = session.getSessionId?.() ?? "default";

      await runner.runTurn("做一个实验数据整理小工具，仅写 brief.txt");
      assert.equal(clarifier.getBrief(sid)?.version, 1);
      assert.deepEqual(clarifier.getBrief(sid)?.constraints, []);

      // 补问 1：命中数据规模与运行环境约束 -> 升级为 v2，保留全部 6 条问答
      await emitEvent("agent:question:answered", {
        sessionId: sid,
        content:
          "# Questions\n\n输入数据的规模与隐私边界如何？这决定「限制」维度里的分块策略与脱敏要求。\n小批量、无敏感信息\n\n运行环境与依赖限制希望怎么约定？\n纯标准库、离线运行"
      });
      const v2 = clarifier.getBrief(sid);
      assert.ok(v2);
      assert.equal(v2.version, 2);
      assert.deepEqual(v2.constraints, ["小批量、无敏感信息", "纯标准库、离线运行"]);
      assert.equal(v2.answers.length, 6);
      assert.equal(v2.deliverable, "清洗后的表格文件、结构化报告 / JSON");

      // 补问 2：无关问答 -> 维持 v2 不变
      await emitEvent("agent:question:answered", {
        sessionId: sid,
        content: "# Questions\n\n需要用表格还是列表排版回复？\n表格"
      });
      assert.equal(clarifier.getBrief(sid)?.version, 2);

      // 补问 3：另一会话无已确认简报 -> 严格隔离，不受影响
      await emitEvent("agent:question:answered", {
        sessionId: "other-session",
        content: "# Questions\n\n运行环境限制？\n纯离线"
      });
      assert.equal(clarifier.getBrief("other-session"), undefined);

      // 补问 4：模型差异分析返回无效 JSON 时回退到保守关键词归类 -> 升级为 v3
      await emitEvent("agent:question:answered", {
        sessionId: sid,
        content: "# Questions\n\n是否还有其他明确不做的内容？\n不提供 Web 界面"
      });
      const v3 = clarifier.getBrief(sid);
      assert.ok(v3);
      assert.equal(v3.version, 3);
      assert.deepEqual(v3.outOfScope, ["不提供 Web 界面"]);
      assert.equal(v3.answers.length, 7);

      // 校验磁盘持久化包含 briefHistory (v1, v2)
      const persisted = JSON.parse(await readFile(join(dir, ".lincode", "clarifier", `${sid}.json`), "utf8")) as {
        brief?: { version: number };
        briefHistory?: { version: number }[];
      };
      assert.equal(persisted.brief?.version, 3);
      assert.deepEqual(
        persisted.briefHistory?.map((b) => b.version),
        [1, 2]
      );
    } finally {
      await rt1.shutdown();
    }

    // 4. 重启恢复验证
    const rt2 = await setupRuntime(dir, provider, { clarifierConfig: { confirmBrief: false } });
    try {
      const recovered = rt2.getService(TaskClarifierServiceKey).getBrief("default");
      assert.ok(recovered);
      assert.equal(recovered.version, 3);
      assert.deepEqual(recovered.constraints, ["小批量、无敏感信息", "纯标准库、离线运行"]);
      assert.deepEqual(recovered.outOfScope, ["不提供 Web 界面"]);
      assert.equal(recovered.answers.length, 7);
    } finally {
      await rt2.shutdown();
    }
  });
});
