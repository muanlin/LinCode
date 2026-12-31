/**
 * 团队编排插件 (agent-teams) 确定性单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createSubagentPlugin } from "../../src/plugins/subagent.ts";
import { createAgentTeamsPlugin } from "../../src/plugins/agent-teams/index.ts";
import {
  AgentGuardRegistryKey,
  AgentTeamServiceKey,
  ApprovalPortKey,
  CommandRegistryKey,
  ModelProviderKey,
  SubagentServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type SubagentBackend
} from "../../src/contracts/services.ts";
import type { ModelProvider } from "../../src/contracts/model.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import { TeamStore } from "../../src/plugins/agent-teams/state.ts";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "lincode-teams-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function execTool(runtime: PluginRuntime, name: string, args: Record<string, unknown>) {
  const executor = runtime.getService(ToolExecutorKey);
  return executor.execute({ id: `call-${Math.random().toString(36).slice(2)}`, name, rawArguments: JSON.stringify(args) });
}

async function setupRuntime(
  rootDir: string,
  options: {
    allowWrite?: boolean;
    maxConcurrency?: number;
    maxSharedSteps?: number;
    approvalDecision?: boolean;
  } = {}
): Promise<PluginRuntime> {
  const model: ModelProvider = {
    name: "team-mock-model",
    async complete() {
      return { content: "mock-done", finishReason: "stop" };
    }
  };
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  await runtime.startAll([
    {
      plugin: {
        id: "test-model",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [ModelProviderKey, ...(options.approvalDecision !== undefined ? [ApprovalPortKey] : [])],
        activate(ctx) {
          ctx.provide(ModelProviderKey, model);
          if (options.approvalDecision !== undefined) {
            ctx.provide(ApprovalPortKey, {
              async requestApproval() {
                return options.approvalDecision!;
              }
            });
          }
        }
      }
    },
    { plugin: createMemorySessionPlugin() },
    {
      plugin: options.allowWrite
        ? {
            id: "policy-allow-test",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            provides: [createReadOnlyPolicyPlugin().provides![0]!],
            activate(ctx) {
              ctx.provide(createReadOnlyPolicyPlugin().provides![0]!, {
                async evaluate() {
                  return { decision: "allow" as const };
                }
              });
            }
          }
        : createReadOnlyPolicyPlugin()
    },
    { plugin: createToolsPlugin() },
    { plugin: createBasicContextPlugin() },
    { plugin: createCommandsPlugin() },
    {
      plugin: createSubagentPlugin(),
      config: {
        maxConcurrency: options.maxConcurrency ?? 3,
        maxSharedStepsPerTurn: options.maxSharedSteps ?? 20,
        maxSharedToolCallsPerTurn: 40
      }
    },
    {
      plugin: createAgentTeamsPlugin(),
      config: { rootDir, workspaceStateDir: ".lincode", defaultMaxRetries: 1 }
    }
  ]);
  return runtime;
}

test("agent-teams: DAG 循环依赖与无效引用校验", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true });
    try {
      await execTool(runtime, "team_create", { name: "dag-test" });
      await execTool(runtime, "team_create_task", { subject: "任务1" });
      const badRef = await execTool(runtime, "team_create_task", { subject: "任务2", dependencies: ["t999"] });
      assert.equal(badRef.ok, false);
      assert.match(badRef.output, /不存在的依赖/);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: 并行依赖调度、仅传直接依赖摘要与外部后端复用", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true, maxConcurrency: 3 });
    try {
      const seenPrompts = new Map<string, string>();
      const startOrder: string[] = [];
      let concurrentNow = 0;
      let maxObservedConcurrency = 0;

      const externalBackend: SubagentBackend = {
        info: { id: "ext-worker", displayName: "Mock External", kind: "external", readOnly: false, description: "test" },
        async execute(req) {
          const match = /任务 ID: (t\d+)/.exec(req.task);
          const taskId = match?.[1] ?? "unknown";
          seenPrompts.set(taskId, req.task);
          startOrder.push(taskId);
          concurrentNow += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, concurrentNow);
          await new Promise((r) => setTimeout(r, 30));
          concurrentNow -= 1;
          return { status: "completed", reply: `OUTPUT_OF_${taskId}`, steps: 1, toolCallsExecuted: 0 };
        }
      };
      runtime.getService(SubagentServiceKey).registerBackend(externalBackend);

      await execTool(runtime, "team_create", { name: "parallel-demo", goal: "并行测试" });
      await execTool(runtime, "team_add_member", { name: "m1", role: "eng", backend: "ext-worker" });
      await execTool(runtime, "team_add_member", { name: "m2", role: "eng", backend: "ext-worker" });

      await execTool(runtime, "team_create_task", { subject: "独立任务A", write_scope: ["src/a.ts"] });
      await execTool(runtime, "team_create_task", { subject: "独立任务B", write_scope: ["src/b.ts"] });
      await execTool(runtime, "team_create_task", { subject: "汇总任务C", dependencies: ["t1", "t2"] });

      const dispatchRes = await execTool(runtime, "team_dispatch", { run_until_blocked: true });
      assert.equal(dispatchRes.ok, true);
      assert.equal(maxObservedConcurrency, 2);
      assert.equal(startOrder[2], "t3");

      const t3Prompt = seenPrompts.get("t3") ?? "";
      assert.match(t3Prompt, /OUTPUT_OF_t1/);
      assert.match(t3Prompt, /OUTPUT_OF_t2/);

      const status = JSON.parse((await execTool(runtime, "team_status", {})).output);
      assert.equal(status.status, "completed");
      assert.equal(status.tasks.every((t: { status: string }) => t.status === "completed"), true);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: 写入范围冲突串行化、运行时守卫与权限审批", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true, approvalDecision: true });
    try {
      // 注册一个模拟写文件工具
      runtime.getService(ToolRegistryKey).register({
        name: "write_file",
        description: "mock write",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        async execute(args) {
          return `wrote ${String(args["path"])}`;
        }
      });

      let overlap = false;
      let active = 0;
      const scopeBackend: SubagentBackend = {
        info: { id: "scope-worker", displayName: "Scope", kind: "external", readOnly: false, description: "test" },
        async execute(req) {
          active += 1;
          if (active > 1) overlap = true;
          // 成员尝试越权调用队长工具与越界写文件，必须被 AgentGuard 拦截
          const captainCall = await execTool(runtime, "team_create_task", { subject: "越权任务" });
          assert.equal(captainCall.ok, false);
          assert.match(captainCall.output, /权限拒绝/);

          if (req.task.includes("t1")) {
            const badWrite = await execTool(runtime, "write_file", { path: "src/other/secret.ts" });
            assert.equal(badWrite.ok, false);
            assert.match(badWrite.output, /写入范围拒绝/);
            const okWrite = await execTool(runtime, "write_file", { path: "src/shared/a.ts" });
            assert.equal(okWrite.ok, true);
          }
          await new Promise((r) => setTimeout(r, 20));
          active -= 1;
          return { status: "completed", reply: "ok", steps: 1, toolCallsExecuted: 0 };
        }
      };
      runtime.getService(SubagentServiceKey).registerBackend(scopeBackend);

      await execTool(runtime, "team_create", { name: "scope-team" });
      await execTool(runtime, "team_add_member", { name: "w1", backend: "scope-worker" });
      await execTool(runtime, "team_add_member", { name: "w2", backend: "scope-worker" });
      await execTool(runtime, "team_create_task", { subject: "改共享目录1", write_scope: ["src/shared"] });
      await execTool(runtime, "team_create_task", { subject: "改共享目录2", write_scope: ["src/shared/sub.ts"] });

      await execTool(runtime, "team_dispatch", { run_until_blocked: true });
      assert.equal(overlap, false, "写入范围冲突的任务不应并行执行");

      // 范围变更申请经队长审批（ApprovalPort 允许）
      const reqRes = await execTool(runtime, "team_request_scope", {
        task_id: "t1",
        paths: ["docs/note.md"],
        reason: "补充说明"
      });
      const reqObj = JSON.parse(reqRes.output);
      const approveRes = await execTool(runtime, "team_handle_scope_request", {
        request_id: reqObj.id,
        approve: true
      });
      assert.equal(JSON.parse(approveRes.output).status, "approved");

      // 验证单代理调用时守卫透明放行
      assert.equal(runtime.getService(AgentGuardRegistryKey).pending(), undefined);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: 过期 attempt_id 拒绝与失败不自动无上限重派", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true });
    try {
      let attemptSeen = 0;
      const failBackend: SubagentBackend = {
        info: { id: "fail-worker", displayName: "Fail", kind: "external", readOnly: false, description: "test" },
        async execute() {
          attemptSeen += 1;
          return { status: "failed", reply: "", error: "模拟失败", steps: 1, toolCallsExecuted: 0 };
        }
      };
      runtime.getService(SubagentServiceKey).registerBackend(failBackend);

      await execTool(runtime, "team_create", { name: "retry-team" });
      await execTool(runtime, "team_add_member", { name: "w1", backend: "fail-worker" });
      await execTool(runtime, "team_create_task", { subject: "易失败任务", max_retries: 1 });

      await execTool(runtime, "team_dispatch", { run_until_blocked: true });
      assert.equal(attemptSeen, 1);

      const statusAfterFail = JSON.parse((await execTool(runtime, "team_status", {})).output);
      const oldAttemptId = statusAfterFail.tasks[0].attemptId;
      assert.equal(statusAfterFail.tasks[0].status, "failed");

      // 显式重派 1 次（attempt 变为 2）
      const reassignRes = await execTool(runtime, "team_reassign_task", { task_id: "t1", reason: "重试一次" });
      assert.equal(reassignRes.ok, true);

      // 携带过期 attempt_id 更新必须被拒绝
      const staleRes = await execTool(runtime, "team_update_task", {
        task_id: "t1",
        attempt_id: oldAttemptId,
        status: "completed",
        output: "stale"
      });
      assert.equal(staleRes.ok, false);
      assert.match(staleRes.output, /过期/);

      // 再次派发并失败，已达 max_retries=1 上限，禁止继续重派
      await execTool(runtime, "team_dispatch", {});
      assert.equal(attemptSeen, 2);
      const overLimit = await execTool(runtime, "team_reassign_task", { task_id: "t1" });
      assert.equal(overLimit.ok, false);
      assert.match(overLimit.output, /重试上限/);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: 重启恢复标记未知执行为 needs_verification、消息去重与会话隔离", async () => {
  await withTempDir(async (dir) => {
    const store = new TeamStore({ rootDir: dir, workspaceStateDir: ".lincode", maxMessagesPerInbox: 5 });
    await store.saveTeam({
      id: "recover-team",
      name: "Recover Team",
      sessionId: "default",
      status: "active",
      taskSeq: 2,
      members: [{ name: "w1", role: "eng", backend: "builtin", status: "working", joinedAt: Date.now() }],
      tasks: [
        {
          id: "t1",
          subject: "已完成任务",
          status: "completed",
          dependencies: [],
          writeScope: [],
          attempt: 1,
          maxRetries: 1,
          output: "verified-result",
          createdAt: Date.now(),
          updatedAt: Date.now()
        },
        {
          id: "t2",
          subject: "中断的写任务",
          status: "in_progress",
          assignee: "w1",
          dependencies: ["t1"],
          writeScope: ["src/x.ts"],
          attempt: 1,
          maxRetries: 1,
          attemptId: "old-att",
          runId: "dead-run",
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
      ],
      scopeRequests: [],
      createdAt: Date.now(),
      updatedAt: Date.now()
    });

    const runtime = await setupRuntime(dir, { allowWrite: true });
    try {
      const teams = runtime.getService(AgentTeamServiceKey).listTeams("default");
      assert.equal(teams.length, 1);
      assert.equal(teams[0]!.tasks[0]!.status, "completed");
      assert.equal(teams[0]!.tasks[0]!.output, "verified-result");
      assert.equal(teams[0]!.tasks[1]!.status, "needs_verification");
      assert.equal(teams[0]!.tasks[1]!.attemptId, undefined);

      // 会话隔离
      assert.equal(runtime.getService(AgentTeamServiceKey).listTeams("other-session").length, 0);

      // 消息去重
      const m1 = JSON.parse(
        (await execTool(runtime, "team_send_message", { to: "w1", content: "hello", dedupe_key: "k1" })).output
      );
      const m2 = JSON.parse(
        (await execTool(runtime, "team_send_message", { to: "w1", content: "hello", dedupe_key: "k1" })).output
      );
      assert.equal(m1.deduplicated, false);
      assert.equal(m2.deduplicated, true);
      assert.equal(m1.message.id, m2.message.id);

      // /team 命令与暂停控制
      const io = { info: () => {}, warn: () => {}, error: () => {}, raw: () => {} };
      await runtime.getService(CommandRegistryKey).execute("/team pause recover-team", dir, io);
      assert.equal(runtime.getService(AgentTeamServiceKey).getTeam("recover-team")?.status, "paused");

      // 卸载清理
      await runtime.unmount("agent-teams");
      assert.equal(runtime.hasService(AgentTeamServiceKey), false);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: DAG 自依赖与循环依赖检测", () => {
  const mk = (id: string, deps: string[]) => ({
    id,
    subject: id,
    status: "pending" as const,
    dependencies: deps,
    writeScope: [],
    attempt: 0,
    maxRetries: 1,
    createdAt: 0,
    updatedAt: 0
  });
  return import("../../src/plugins/agent-teams/graph.ts").then(({ validateTaskDependencies }) => {
    assert.throws(() => validateTaskDependencies([mk("t1", [])], "t1", ["t1"]), /不能依赖自身/);
    assert.throws(
      () => validateTaskDependencies([mk("t1", ["t2"]), mk("t2", [])], "t2", ["t1"]),
      /循环依赖/
    );
  });
});

test("agent-teams: 并发重复认领保护与共享预算耗尽处理", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true, maxConcurrency: 3 });
    try {
      let executions = 0;
      const slowBackend: SubagentBackend = {
        info: { id: "slow-worker", displayName: "Slow", kind: "external", readOnly: false, description: "test" },
        async execute() {
          executions += 1;
          await new Promise((r) => setTimeout(r, 40));
          return { status: "completed", reply: "once", steps: 1, toolCallsExecuted: 0 };
        }
      };
      runtime.getService(SubagentServiceKey).registerBackend(slowBackend);

      await execTool(runtime, "team_create", { name: "dedupe-claim" });
      await execTool(runtime, "team_add_member", { name: "m1", backend: "slow-worker" });
      await execTool(runtime, "team_add_member", { name: "m2", backend: "slow-worker" });
      await execTool(runtime, "team_create_task", { subject: "唯一任务" });

      await Promise.all([
        execTool(runtime, "team_dispatch", {}),
        execTool(runtime, "team_dispatch", {})
      ]);
      assert.equal(executions, 1);
    } finally {
      await runtime.shutdown();
    }

    // 共享预算耗尽场景
    const budgetRt = await setupRuntime(dir, { allowWrite: true, maxSharedSteps: 1 });
    try {
      const budgetBackend: SubagentBackend = {
        info: { id: "budget-worker", displayName: "Budget", kind: "external", readOnly: false, description: "test" },
        async execute() {
          return { status: "budget_exhausted", reply: "步数耗尽", steps: 1, toolCallsExecuted: 0 };
        }
      };
      budgetRt.getService(SubagentServiceKey).registerBackend(budgetBackend);
      await execTool(budgetRt, "team_create", { name: "budget-team" });
      await execTool(budgetRt, "team_add_member", { name: "b1", backend: "budget-worker" });
      await execTool(budgetRt, "team_create_task", { subject: "超预算任务" });
      await execTool(budgetRt, "team_dispatch", { run_until_blocked: true });
      const st = JSON.parse((await execTool(budgetRt, "team_status", {})).output);
      assert.equal(st.tasks[0].status, "failed");
      assert.match(st.tasks[0].error, /步数耗尽/);
    } finally {
      await budgetRt.shutdown();
    }
  });
});

test("agent-teams: 权限审批拒绝时写入范围保持不变", async () => {
  await withTempDir(async (dir) => {
    const runtime = await setupRuntime(dir, { allowWrite: true, approvalDecision: false });
    try {
      await execTool(runtime, "team_create", { name: "deny-scope" });
      await execTool(runtime, "team_create_task", { subject: "只读分析" });
      const reqObj = JSON.parse(
        (
          await execTool(runtime, "team_request_scope", {
            task_id: "t1",
            paths: ["src/secret.ts"],
            reason: "尝试修改"
          })
        ).output
      );
      const handled = JSON.parse(
        (
          await execTool(runtime, "team_handle_scope_request", {
            request_id: reqObj.id,
            approve: true
          })
        ).output
      );
      assert.equal(handled.status, "denied");
      const st = JSON.parse((await execTool(runtime, "team_status", {})).output);
      assert.deepEqual(st.tasks[0].writeScope, []);
    } finally {
      await runtime.shutdown();
    }
  });
});

test("agent-teams: 真实 policy-mode 权限分类、Plan/deny-all 拦截与只读 run_command 守卫", async () => {
  const { createModeManagerPlugin } = await import("../../src/plugins/mode-manager.ts");
  const { createModePolicyPlugin } = await import("../../src/plugins/policy-mode.ts");
  const { createLocalPolicyPlugin } = await import("../../src/plugins/policy-local.ts");
  const { createFilesReadToolPlugin, createFilesWriteToolPlugin, createShellToolPlugin } = await import("../../src/plugins/builtin-tools.ts");
  const { ModeServiceKey, PermissionServiceKey, PolicyServiceKey } = await import("../../src/contracts/services.ts");
  const { readFile } = await import("node:fs/promises");

  await withTempDir(async (dir) => {
    // 1. 真实 policy-local：team_status 只读放行，team_create 走审批
    const localApprovals: string[] = [];
    const localRt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await localRt.startAll([
      {
        plugin: {
          id: "test-local-approval",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ApprovalPortKey],
          activate(ctx) {
            ctx.provide(ApprovalPortKey, {
              async requestApproval(req) {
                localApprovals.push(req.toolName);
                return req.toolName === "team_create";
              }
            });
          }
        }
      },
      { plugin: createLocalPolicyPlugin(dir) }
    ]);
    try {
      const localPolicy = localRt.getService(PolicyServiceKey);
      assert.equal((await localPolicy.evaluate("team_status", {})).decision, "allow");
      assert.equal((await localPolicy.evaluate("team_create", { name: "t" })).decision, "allow");
      assert.equal((await localPolicy.evaluate("team_dispatch", {})).decision, "deny");
      assert.deepEqual(localApprovals, ["team_create", "team_dispatch"]);
    } finally {
      await localRt.shutdown();
    }

    // 2. 真实 policy-mode 全链路 + 并行写入 a.txt / b.txt + 依赖只读验收任务 t3
    let activeWriters = 0;
    let maxParallelWriters = 0;
    const timeline: string[] = [];
    let modelStep = 0;
    const model: ModelProvider = {
      name: "team-real-e2e-mock",
      async complete(req) {
        const lastUser = req.messages.find((m) => m.role === "user")?.content ?? "";
        const hasToolResult = req.messages.some((m) => m.role === "tool");
        if (lastUser.includes("任务 ID: t1 ")) {
          if (!hasToolResult) {
            activeWriters += 1;
            maxParallelWriters = Math.max(maxParallelWriters, activeWriters);
            timeline.push("t1:start");
            await new Promise((r) => setTimeout(r, 40));
            return {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [{ id: "tc-w-a", name: "write_file", rawArguments: JSON.stringify({ path: "team-test/a.txt", content: "alpha" }) }]
            };
          }
          activeWriters -= 1;
          timeline.push("t1:done");
          return { content: "已写入 team-test/a.txt = alpha", finishReason: "stop" };
        }
        if (lastUser.includes("任务 ID: t2 ")) {
          if (!hasToolResult) {
            activeWriters += 1;
            maxParallelWriters = Math.max(maxParallelWriters, activeWriters);
            timeline.push("t2:start");
            await new Promise((r) => setTimeout(r, 40));
            return {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [{ id: "tc-w-b", name: "write_file", rawArguments: JSON.stringify({ path: "team-test/b.txt", content: "beta" }) }]
            };
          }
          activeWriters -= 1;
          timeline.push("t2:done");
          return { content: "已写入 team-test/b.txt = beta", finishReason: "stop" };
        }
        if (lastUser.includes("任务 ID: t3 ")) {
          const toolCount = req.messages.filter((m) => m.role === "tool").length;
          if (toolCount === 0) {
            timeline.push("t3:start");
            return {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                { id: "tc-r-a", name: "read_file", rawArguments: JSON.stringify({ path: "team-test/a.txt" }) },
                { id: "tc-r-b", name: "read_file", rawArguments: JSON.stringify({ path: "team-test/b.txt" }) },
                { id: "tc-deny-cmd", name: "run_command", rawArguments: JSON.stringify({ command: "echo hi" }) }
              ]
            };
          }
          timeline.push("t3:done");
          const toolMsgs = req.messages.filter((m) => m.role === "tool").map((m) => m.content);
          return {
            content: `验收通过: ${toolMsgs.filter((c) => c.includes("alpha") || c.includes("beta")).length === 2 ? "OK" : "BAD"}`,
            finishReason: "stop"
          };
        }
        modelStep += 1;
        return { content: `unused-${modelStep}`, finishReason: "stop" };
      }
    };

    const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt.startAll([
      {
        plugin: {
          id: "test-model-and-approval",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey, ApprovalPortKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, model);
            ctx.provide(ApprovalPortKey, {
              async requestApproval() {
                return false;
              }
            });
          }
        }
      },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
      { plugin: createMemorySessionPlugin() },
      { plugin: createModePolicyPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode" } },
      { plugin: createToolsPlugin() },
      { plugin: createFilesReadToolPlugin(), config: { rootDir: dir } },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: dir } },
      { plugin: createShellToolPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode" } },
      { plugin: createBasicContextPlugin() },
      { plugin: createCommandsPlugin() },
      { plugin: createSubagentPlugin(), config: { maxConcurrency: 3, maxSharedStepsPerTurn: 20, maxSharedToolCallsPerTurn: 40 } },
      { plugin: createAgentTeamsPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode", defaultMaxRetries: 1 } }
    ]);

    try {
      const modeSvc = rt.getService(ModeServiceKey);
      const permSvc = rt.getService(PermissionServiceKey);
      const policy = rt.getService(PolicyServiceKey);

      // deny-all 拦截所有非只读团队工具
      permSvc.setPermissionMode("deny-all");
      assert.equal((await policy.evaluate("team_create", { name: "blocked" })).decision, "deny");
      assert.equal((await policy.evaluate("team_dispatch", {})).decision, "deny");
      assert.equal((await policy.evaluate("team_status", {})).decision, "allow");

      // ask 档位下无批准则拒绝
      permSvc.setPermissionMode("ask");
      assert.equal((await policy.evaluate("team_create", { name: "ask-blocked" })).decision, "deny");

      // allow-all + Build 模式下完整并行团队执行与依赖验收
      permSvc.setPermissionMode("allow-all");
      modeSvc.setMode("build");
      assert.equal((await execTool(rt, "team_create", { name: "e2e-team", goal: "并行写入与只读验收" })).ok, true);
      assert.equal((await execTool(rt, "team_add_member", { name: "writer-a", role: "writer" })).ok, true);
      assert.equal((await execTool(rt, "team_add_member", { name: "writer-b", role: "writer" })).ok, true);
      assert.equal((await execTool(rt, "team_add_member", { name: "verifier", role: "reviewer" })).ok, true);

      assert.equal((await execTool(rt, "team_create_task", {
        subject: "写 a.txt",
        assignee: "writer-a",
        write_scope: ["team-test/a.txt"]
      })).ok, true);
      assert.equal((await execTool(rt, "team_create_task", {
        subject: "写 b.txt",
        assignee: "writer-b",
        write_scope: ["team-test/b.txt"]
      })).ok, true);
      assert.equal((await execTool(rt, "team_create_task", {
        subject: "只读验收",
        assignee: "verifier",
        dependencies: ["t1", "t2"],
        write_scope: []
      })).ok, true);

      // Plan 只读模式下禁止派发含写入范围的任务
      modeSvc.setMode("plan");
      const planDispatch = await policy.evaluate("team_dispatch", {});
      assert.equal(planDispatch.decision, "deny");
      modeSvc.setMode("build");

      const dispatchRes = await execTool(rt, "team_dispatch", { run_until_blocked: true });
      assert.equal(dispatchRes.ok, true);
      const dispatchJson = JSON.parse(dispatchRes.output) as {
        dispatched: { taskId: string; runId?: string; status: string }[];
        teamStatus: string;
      };
      assert.equal(dispatchJson.teamStatus, "completed");
      assert.equal(dispatchJson.dispatched.length, 3);
      for (const item of dispatchJson.dispatched) {
        assert.ok(item.runId, `任务 ${item.taskId} 应包含真实子代理 runId`);
        assert.equal(item.status, "completed");
      }

      assert.equal(maxParallelWriters, 2, "t1 与 t2 应真实并行执行");
      const t3Start = timeline.indexOf("t3:start");
      assert.ok(t3Start > timeline.indexOf("t1:done"), "t3 必须在 t1 完成后才启动");
      assert.ok(t3Start > timeline.indexOf("t2:done"), "t3 必须在 t2 完成后才启动");

      assert.equal(await readFile(join(dir, "team-test", "a.txt"), "utf8"), "alpha");
      assert.equal(await readFile(join(dir, "team-test", "b.txt"), "utf8"), "beta");
      assert.equal(rt.getService(SubagentServiceKey).listRuns().length, 3);
    } finally {
      await rt.shutdown();
    }
  });
});

test("agent-teams: 成员业务白名单保留协作基础工具，严格禁止队长越权/他人任务/过期attempt/提示词不一致", async () => {
  const { resolveMemberToolPolicy } = await import("../../src/plugins/agent-teams/scheduler.ts");
  const { createModeManagerPlugin } = await import("../../src/plugins/mode-manager.ts");
  const { createModePolicyPlugin } = await import("../../src/plugins/policy-mode.ts");
  const { createFilesReadToolPlugin, createFilesWriteToolPlugin, createShellToolPlugin } = await import("../../src/plugins/builtin-tools.ts");
  const { readFile } = await import("node:fs/promises");

  // 1. 纯策略矩阵校验：业务白名单 + 协作工具并存，但黑名单/队长工具/只读约束始终优先
  const writerPolicy = resolveMemberToolPolicy({
    allowedTools: ["write_file", "read_file", "team_create", "team_handle_scope_request"],
    deniedTools: undefined,
    writeScope: ["team/a.txt"]
  });
  assert.ok(writerPolicy.allowedTools?.includes("write_file"));
  assert.ok(writerPolicy.allowedTools?.includes("read_file"));
  assert.ok(writerPolicy.allowedTools?.includes("team_update_task"));
  assert.ok(writerPolicy.allowedTools?.includes("team_send_message"));
  assert.ok(writerPolicy.allowedTools?.includes("team_request_scope"));
  assert.ok(writerPolicy.allowedTools?.includes("team_status"));
  assert.equal(writerPolicy.allowedTools?.includes("team_create"), false);
  assert.equal(writerPolicy.allowedTools?.includes("team_handle_scope_request"), false);
  assert.equal(writerPolicy.canUpdateTask, true);
  assert.equal(writerPolicy.canRequestScope, true);

  const readOnlyPolicy = resolveMemberToolPolicy({
    allowedTools: ["read_file", "write_file", "run_command"],
    deniedTools: ["team_request_scope"],
    writeScope: []
  });
  assert.ok(readOnlyPolicy.allowedTools?.includes("read_file"));
  assert.ok(readOnlyPolicy.allowedTools?.includes("team_update_task"));
  assert.equal(readOnlyPolicy.allowedTools?.includes("write_file"), false);
  assert.equal(readOnlyPolicy.allowedTools?.includes("run_command"), false);
  assert.equal(readOnlyPolicy.allowedTools?.includes("team_request_scope"), false);
  assert.equal(readOnlyPolicy.canUpdateTask, true);
  assert.equal(readOnlyPolicy.canRequestScope, false);

  const noUpdatePolicy = resolveMemberToolPolicy({
    allowedTools: ["read_file"],
    deniedTools: ["team_update_task"],
    writeScope: []
  });
  assert.equal(noUpdatePolicy.canUpdateTask, false);
  assert.equal(noUpdatePolicy.allowedTools?.includes("team_update_task"), false);

  // 2. 真实运行时回归：设置 allowed_tools=["write_file","read_file"] 的成员可正常调用 team_update_task / team_send_message / team_request_scope
  await withTempDir(async (dir) => {
    const seenToolNames = new Map<string, string[]>();
    const seenPrompts = new Map<string, string>();
    const memberResults: Record<string, string> = {};

    const model: ModelProvider = {
      name: "r2-whitelist-mock",
      async complete(req) {
        const userMsg = req.messages.find((m) => m.role === "user")?.content ?? "";
        const toolMsgs = req.messages.filter((m) => m.role === "tool");
        const toolNames = (req.tools ?? []).map((t) => t.name);

        if (userMsg.includes("任务 ID: t1 ")) {
          seenToolNames.set("t1", toolNames);
          seenPrompts.set("t1", userMsg);
          const attemptMatch = /attempt_id=([a-f0-9-]+)/i.exec(userMsg);
          const attemptId = attemptMatch?.[1] ?? "";
          if (toolMsgs.length === 0) {
            return {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                { id: "c1", name: "write_file", rawArguments: JSON.stringify({ path: "team/a.txt", content: "alpha" }) },
                { id: "c2", name: "write_file", rawArguments: JSON.stringify({ path: "team/outside.txt", content: "bad" }) },
                { id: "c3", name: "team_update_task", rawArguments: JSON.stringify({ task_id: "t2", attempt_id: attemptId, status: "completed" }) },
                { id: "c4", name: "team_update_task", rawArguments: JSON.stringify({ task_id: "t1", attempt_id: "stale-attempt", status: "completed" }) },
                { id: "c5", name: "team_send_message", rawArguments: JSON.stringify({ to: "captain", content: "已完成写入", dedupe_key: "done-t1" }) },
                { id: "c6", name: "team_request_scope", rawArguments: JSON.stringify({ paths: ["team/extra.txt"], reason: "测试申请" }) },
                { id: "c7", name: "team_handle_scope_request", rawArguments: JSON.stringify({ request_id: "sr-fake", approve: true }) },
                { id: "c8", name: "team_update_task", rawArguments: JSON.stringify({ task_id: "t1", attempt_id: attemptId, status: "completed", output: "alpha written", evidence: "ok" }) }
              ]
            };
          }
          for (const msg of toolMsgs) {
            if (msg.toolCallId) memberResults[msg.toolCallId] = msg.content;
          }
          return { content: "t1 done", finishReason: "stop" };
        }

        if (userMsg.includes("任务 ID: t2 ")) {
          seenToolNames.set("t2", toolNames);
          seenPrompts.set("t2", userMsg);
          return { content: "t2 done", finishReason: "stop" };
        }

        return { content: "ok", finishReason: "stop" };
      }
    };

    const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt.startAll([
      {
        plugin: {
          id: "test-model",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey, ApprovalPortKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, model);
            ctx.provide(ApprovalPortKey, { async requestApproval() { return false; } });
          }
        }
      },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "allow-all" } },
      { plugin: createMemorySessionPlugin() },
      { plugin: createModePolicyPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode" } },
      { plugin: createToolsPlugin() },
      { plugin: createFilesReadToolPlugin(), config: { rootDir: dir } },
      { plugin: createFilesWriteToolPlugin(), config: { rootDir: dir } },
      { plugin: createShellToolPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode" } },
      { plugin: createBasicContextPlugin() },
      { plugin: createCommandsPlugin() },
      { plugin: createSubagentPlugin(), config: { maxConcurrency: 2, maxSharedStepsPerTurn: 16, maxSharedToolCallsPerTurn: 32 } },
      { plugin: createAgentTeamsPlugin(), config: { rootDir: dir, workspaceStateDir: ".lincode", defaultMaxRetries: 0 } }
    ]);

    try {
      await execTool(rt, "team_create", { name: "r2-team" });
      await execTool(rt, "team_add_member", {
        name: "agent-a",
        role: "engineer",
        allowed_tools: ["write_file", "read_file", "team_create"]
      });
      await execTool(rt, "team_add_member", {
        name: "reviewer",
        role: "reviewer",
        allowed_tools: ["read_file", "write_file"],
        denied_tools: ["team_update_task", "team_request_scope"]
      });
      await execTool(rt, "team_create_task", {
        subject: "写 a.txt",
        assignee: "agent-a",
        write_scope: ["team/a.txt"]
      });
      await execTool(rt, "team_create_task", {
        subject: "只读审核",
        assignee: "reviewer",
        dependencies: ["t1"],
        write_scope: []
      });

      const dispatchRes = await execTool(rt, "team_dispatch", { run_until_blocked: true });
      assert.equal(dispatchRes.ok, true);

      // agent-a 的工具集保留协作基础工具且排除队长专属工具
      const t1Tools = seenToolNames.get("t1") ?? [];
      assert.ok(t1Tools.includes("write_file"));
      assert.ok(t1Tools.includes("team_update_task"));
      assert.ok(t1Tools.includes("team_send_message"));
      assert.ok(t1Tools.includes("team_request_scope"));
      assert.ok(t1Tools.includes("team_status"));
      assert.equal(t1Tools.includes("team_create"), false);
      assert.equal(t1Tools.includes("team_handle_scope_request"), false);
      assert.match(seenPrompts.get("t1") ?? "", /team_update_task/);

      // reviewer 被显式禁用 team_update_task / team_request_scope 且只读无 write_file，提示词不得再要求调用
      const t2Tools = seenToolNames.get("t2") ?? [];
      assert.ok(t2Tools.includes("read_file"));
      assert.equal(t2Tools.includes("write_file"), false);
      assert.equal(t2Tools.includes("team_update_task"), false);
      assert.equal(t2Tools.includes("team_request_scope"), false);
      assert.doesNotMatch(seenPrompts.get("t2") ?? "", /请调用 team_update_task/);
      assert.match(seenPrompts.get("t2") ?? "", /未启用 team_update_task/);

      // 校验各项正反调用结果
      assert.match(memberResults["c1"] ?? "", /成功写入/);
      assert.match(memberResults["c2"] ?? "", /写入范围拒绝/);
      assert.match(memberResults["c3"] ?? "", /权限拒绝/);
      assert.match(memberResults["c4"] ?? "", /attempt_id 已过期或不匹配/);
      assert.match(memberResults["c5"] ?? "", /已完成写入/);
      assert.match(memberResults["c6"] ?? "", /pending/);
      assert.match(memberResults["c7"] ?? "", /无权调用工具|权限拒绝/);
      assert.match(memberResults["c8"] ?? "", /"status": "completed"/);

      assert.equal(await readFile(join(dir, "team", "a.txt"), "utf8"), "alpha");
      const status = JSON.parse((await execTool(rt, "team_status", {})).output);
      assert.equal(status.status, "completed");
      assert.equal(status.tasks[0].output, "alpha written");
      assert.equal(status.scopeRequests.length, 1);
      assert.equal(status.scopeRequests[0].status, "pending");
    } finally {
      await rt.shutdown();
    }
  });
});
