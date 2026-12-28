/**
 * 第二轮安全与循环守卫的行为测试：
 * 先读后改、权限规则、密钥脱敏、入参修复、循环守卫、后台命令、Markdown 抓取等。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  ApprovalPortKey,
  ModeServiceKey,
  PolicyServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type ApprovalRequest
} from "../../src/contracts/services.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { matchGlob } from "../../src/core/glob-match.ts";
import { htmlToMarkdown } from "../../src/tools/html-text.ts";
import { createSecretRedactor } from "../../src/tools/secret-redact.ts";
import { parseToolArgumentText, repairToolCall } from "../../src/tools/arg-repair.ts";
import { suggestNearbyPaths } from "../../src/tools/path-suggest.ts";
import { createSessionEventMigrator } from "../../src/storage/session-migrations.ts";
import {
  createKillJobTool,
  createListJobsTool,
  createJobOutputTool,
  createShellExecTool
} from "../../src/tools/shell-exec.ts";
import { ShellJobRegistry } from "../../src/tools/shell-jobs.ts";
import { createLocalSandboxService } from "../../src/tools/sandbox-local.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/tool-files-write.ts";
import { createFilesReadToolPlugin } from "../../src/plugins/tool-files-read.ts";
import { createFilesEditToolPlugin } from "../../src/plugins/tool-files-edit.ts";
import { createLoopGuardPlugin } from "../../src/plugins/loop-guard.ts";
import { createAgentInstructionRegistryPlugin } from "../../src/plugins/agent-instructions.ts";
import { createNestedRulesPlugin } from "../../src/plugins/context-nested-rules.ts";
import { createCodeSearchToolPlugin } from "../../src/plugins/tool-code-search.ts";
import { createDocumentToolPlugin } from "../../src/plugins/tool-document.ts";

const silent = () => ({ info: () => {}, warn: () => {}, error: () => {} });
const buildMode = { defaultMode: "build", defaultPermission: "allow-all" } as const;

function approvalPlugin(requests: ApprovalRequest[], approve: (req: ApprovalRequest) => boolean = () => true): PluginDefinition {
  return {
    id: "test-approval",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    provides: [ApprovalPortKey],
    activate(ctx) {
      ctx.provide(ApprovalPortKey, {
        async requestApproval(req) {
          requests.push(req);
          return approve(req);
        }
      });
    }
  };
}

/** 测试用：暴露事件总线，便于手动派发工具结果事件 */
function eventProbePlugin(): { plugin: PluginDefinition; emit: (event: "agent:tool:result", payload: unknown) => Promise<void> } {
  const probe = {
    emit: async (_event: "agent:tool:result", _payload: unknown): Promise<void> => {
      throw new Error("尚未激活");
    }
  };
  const plugin: PluginDefinition = {
    id: "test-event-probe",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    activate(ctx) {
      probe.emit = (event, payload) => ctx.emit(event, payload as never);
    }
  };
  return { plugin, emit: (event, payload) => probe.emit(event, payload) };
}

describe("先读后改", () => {
  it("未读取的既有文件不能修改；读取后可修改；外部改动后必须重新读取", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-observe-"));
    await writeFile(join(rootDir, "a.ts"), "const a = 1;\n", "utf8");
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesReadToolPlugin(), config: { rootDir } },
        { plugin: createFilesEditToolPlugin(), config: { rootDir } }
      ]);
      const executor = runtime.getService(ToolExecutorKey);
      const policy = runtime.getService(PolicyServiceKey);
      const call = (id: string, target: string, replacement: string) =>
        executor.execute({
          id,
          name: "edit_file",
          rawArguments: JSON.stringify({ path: "a.ts", target, replacement })
        });

      const blind = await call("c1", "const a = 1;", "const a = 2;");
      assert.equal(blind.ok, false);
      assert.match(blind.output, /read_file/);

      assert.equal((await executor.execute({ id: "r1", name: "read_file", rawArguments: '{"path":"a.ts"}' })).ok, true);
      const edited = await call("c2", "const a = 1;", "const a = 2;");
      assert.equal(edited.ok, true, edited.output);

      // 工具写入成功后文件被视为已了解，可继续编辑
      await new Promise((resolve) => setTimeout(resolve, 100));
      const again = await call("c3", "const a = 2;", "const a = 3;");
      assert.equal(again.ok, true, again.output);

      await writeFile(join(rootDir, "a.ts"), "const a = 100;\n", "utf8");
      const stale = await policy.evaluate("edit_file", { path: "a.ts", target: "x", replacement: "y" });
      assert.equal(stale.decision, "deny");
      assert.match(stale.reason ?? "", /重新读取/);

      // 新文件可直接创建
      assert.equal((await policy.evaluate("write_file", { path: "new.ts", content: "x" })).decision, "allow");
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("关闭保护后不再要求先读取", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-observe-off-"));
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir, requireReadBeforeEdit: false } }
      ]);
      const decision = await runtime
        .getService(PolicyServiceKey)
        .evaluate("edit_file", { path: "any.ts", target: "x", replacement: "y" });
      assert.equal(decision.decision, "allow");
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});

describe("权限规则列表", () => {
  it("deny 优先；ask 在需确认模式下仍要求确认；allow 免除审批", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-rules-"));
    const requests: ApprovalRequest[] = [];
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
        { plugin: approvalPlugin(requests, () => false) },
        {
          plugin: createModePolicyPlugin(),
          config: {
            rootDir,
            permissionRules: [
              { tool: "web_fetch", effect: "deny", url: "http://blocked.example" },
              { tool: "web_fetch", effect: "ask" },
              { tool: "run_command", effect: "allow", command: "npm test" }
            ]
          }
        }
      ]);
      const policy = runtime.getService(PolicyServiceKey);

      const denied = await policy.evaluate("web_fetch", { url: "http://blocked.example/x" });
      assert.equal(denied.decision, "deny");
      assert.match(denied.reason ?? "", /permissionRules\[0\]/);

      const asked = await policy.evaluate("web_fetch", { url: "https://example.com" });
      assert.notEqual(asked.decision, "allow");
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.toolName, "web_fetch");

      // allow 规则免除审批
      assert.equal((await policy.evaluate("run_command", { command: "npm test -- --runInBand" })).decision, "allow");
      assert.equal(requests.length, 1);
      // 未命中规则的命令仍按 ask 模式确认
      const other = await policy.evaluate("run_command", { command: "npm run build" });
      assert.notEqual(other.decision, "allow");
      assert.equal(requests.length, 2);
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("配置非法时在启动阶段报错", async () => {
    const runtime = new PluginRuntime(silent);
    try {
      await assert.rejects(
        runtime.startAll([
          {
            plugin: createModePolicyPlugin(),
            config: { rootDir: process.cwd(), permissionRules: [{ tool: "x", effect: "maybe" }] }
          }
        ]),
        /effect/
      );
    } finally {
      await runtime.shutdown();
    }
  });

  it("通配符匹配", () => {
    assert.equal(matchGlob("mcp_*", "mcp_git_status"), true);
    assert.equal(matchGlob("mcp_*", "mcp_a_b"), true);
    assert.equal(matchGlob("mcp_*", "mcp"), false);
    assert.equal(matchGlob("**/*.test.ts", "a/b/c.test.ts"), true);
    assert.equal(matchGlob("**/*.test.ts", "c.test.ts"), true);
    assert.equal(matchGlob("**/*.test.ts", "c.ts"), false);
    assert.equal(matchGlob("src/*.ts", "src\\a.ts"), true);
    assert.equal(matchGlob("src/*.ts", "src/sub/a.ts"), false);
    assert.equal(matchGlob("a?c", "abc"), true);
    assert.equal(matchGlob("a?c", "ac"), false);
    assert.equal(matchGlob("src/{a,b}/*.ts", "src/a/x.ts"), true);
    assert.equal(matchGlob("src/{a,b}/*.ts", "src/c/x.ts"), false);
    assert.equal(matchGlob("{a,{b,c}}.txt", "c.txt"), true);
    assert.equal(matchGlob("src/**", "src/a/b.ts"), true);
    assert.equal(matchGlob("file[0-9].txt", "file5.txt"), true);
    assert.equal(matchGlob("file[0-9].txt", "filex.txt"), false);
    assert.equal(matchGlob("file[!0-9].txt", "filea.txt"), true);
    assert.equal(matchGlob("file[!0-9].txt", "file5.txt"), false);
    assert.equal(matchGlob("", "anything"), false);
  });
});

describe("密钥脱敏", () => {
  it("替换疑似密钥的值，保留普通变量与占位值", () => {
    const redactor = createSecretRedactor({
      OPENAI_API_KEY: "sk-abcdef1234567890",
      GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwxyz",
      MY_SECRET: "s3cretpass",
      TOKEN_PATH: "C:\\keys\\token.txt",
      API_KEY: "changeme",
      SHORT_KEY: "abc",
      PLAIN_VALUE: "just-a-long-plain-value"
    });
    const out = redactor('key=sk-abcdef1234567890 token "ghp_abcdefghijklmnopqrstuvwxyz" path C:\\keys\\token.txt keep just-a-long-plain-value');
    assert.equal(out, "key=[已脱敏:OPENAI_API_KEY] token \"[已脱敏:GITHUB_TOKEN]\" path C:\\keys\\token.txt keep just-a-long-plain-value");
    assert.equal(redactor("s3cretpass"), "[已脱敏:MY_SECRET]");
  });
});

describe("入参修复与工具别名", () => {
  const schema = {
    type: "object",
    properties: { path: { type: "string" }, limit: { type: "number" }, recursive: { type: "boolean" } }
  } as const;
  const registered = new Set(["read_file"]);

  it("多包一层的参数文本会被解开", () => {
    assert.deepEqual(parseToolArgumentText('"{\\"limit\\":\\"20\\"}"'), { limit: "20" });
    assert.deepEqual(parseToolArgumentText('{"a":1}'), { a: 1 });
  });

  it("别名、字段别名与标量类型按 schema 修复", () => {
    const repaired = repairToolCall(
      "Read",
      { file_path: "src/a.ts", limit: "20", recursive: "true" },
      (name) => registered.has(name),
      () => schema
    );
    assert.equal(repaired.toolName, "read_file");
    assert.deepEqual(repaired.args, { path: "src/a.ts", limit: 20, recursive: true });
    assert.equal(repaired.notes.length, 2);
  });

  it("无法可靠修复时保持原样", () => {
    const repaired = repairToolCall("read_file", { path: "a.ts", limit: "abc" }, (name) => registered.has(name), () => schema);
    assert.deepEqual(repaired.args, { path: "a.ts", limit: "abc" });
    assert.deepEqual(repaired.notes, []);
    const unknown = repairToolCall("no_such_tool", {}, (name) => registered.has(name), () => schema);
    assert.equal(unknown.toolName, "no_such_tool");
  });

  it("执行流水线使用修复后的参数并给出说明", async () => {
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir: process.cwd() } },
        { plugin: createToolsPlugin(), config: { redactSecrets: false } }
      ]);
      runtime.getService(ToolRegistryKey).register({
        name: "read_file",
        description: "演示",
        metadata: { readOnly: true, category: "tool", shortDescription: "演示" },
        parameters: schema,
        execute: async (args) => `limit=${args["limit"]} recursive=${args["recursive"]}`
      });
      const result = await runtime.getService(ToolExecutorKey).execute({
        id: "alias-1",
        name: "Read",
        rawArguments: JSON.stringify({ file_path: "a.ts", limit: "20", recursive: "true" })
      });
      assert.equal(result.ok, true, result.output);
      assert.match(result.output, /limit=20 recursive=true/);
      assert.match(result.output, /\[调用纠正\]/);
    } finally {
      await runtime.shutdown();
    }
  });
});

describe("循环守卫", () => {
  it("相同参数连续重复达到阈值时提示，成功调用等待类工具或新回合后清零", async () => {
    const runtime = new PluginRuntime(silent);
    try {
      const probe = eventProbePlugin();
      await runtime.startAll([
        { plugin: createAgentInstructionRegistryPlugin() },
        { plugin: createLoopGuardPlugin() },
        { plugin: probe.plugin }
      ]);
      const instructions = runtime.getService(AgentInstructionRegistryKey);
      const args = { command: "npm test" };
      const fire = (n: number, toolName = "run_command", ok = true) =>
        probe.emit("agent:tool:result", { sessionId: "s1", callId: `c${n}`, toolName, args, ok, executed: true });

      await fire(1);
      await fire(2);
      assert.equal((await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000)).length, 0);
      await fire(3);
      const first = await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000);
      assert.equal(first.length, 1);
      assert.match(first[0]!, /连续 3 次/);
      // 提示只发一次
      assert.equal((await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000)).length, 0);

      await fire(4);
      await fire(5);
      const detailed = await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000);
      assert.match(detailed[0]!, /连续 5 次/);
      assert.match(detailed[0]!, /npm test/);

      // 等待类工具成功后结束计数
      await fire(6);
      await probe.emit("agent:tool:result", { sessionId: "s1", callId: "w", toolName: "wait_for_job", args: { jobId: "j" }, ok: true, executed: true });
      await fire(7);
      assert.equal((await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000)).length, 0);
    } finally {
      await runtime.shutdown();
    }
  });

  it("非法阈值在启动阶段报错", async () => {
    const runtime = new PluginRuntime(silent);
    try {
      await assert.rejects(
        runtime.startAll([
          { plugin: createAgentInstructionRegistryPlugin() },
          { plugin: createLoopGuardPlugin(), config: { thresholds: [1] } }
        ]),
        /thresholds/
      );
    } finally {
      await runtime.shutdown();
    }
  });
});

describe("后台命令", () => {
  it("超时后转为后台任务，结束后可查询输出并写入日志", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-jobs-"));
    const jobs = new ShellJobRegistry({ maxJobs: 2, logDir: join(rootDir, "logs") });
    try {
      const run = createShellExecTool({
        rootDir,
        sandbox: createLocalSandboxService({ rootDir }),
        jobs,
        defaultTimeoutMs: 300
      });
      const command = process.platform === "win32" ? "ping -n 3 127.0.0.1 > nul & echo done" : "sleep 1 && echo done";
      const out = JSON.parse(await run.execute({ command })) as Record<string, unknown>;
      assert.equal(out["background"], true);
      const jobId = String(out["jobId"]);

      const finished = await jobs.wait(jobId, 15_000);
      assert.equal(finished.status, "completed");
      assert.equal(finished.exitCode, 0);
      await jobs.flush();
      assert.match(await readFile(finished.logPath!, "utf8"), /done/);

      const report = JSON.parse(
        await createJobOutputTool({ jobs }).execute({ jobId })
      ) as Record<string, unknown>;
      assert.equal(report["status"], "completed");
      assert.match(String(report["stdout"]), /done/);

      // 在等待时间内结束的命令仍按原格式返回
      const direct = JSON.parse(await run.execute({ command: "echo quick" })) as Record<string, unknown>;
      assert.equal(direct["background"], undefined);
      assert.equal(direct["exitCode"], 0);
    } finally {
      await jobs.dispose();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("background=true 立即返回；超过上限或沙箱不支持时给出明确错误", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-jobs-bg-"));
    const jobs = new ShellJobRegistry({ maxJobs: 1 });
    const sandbox = createLocalSandboxService({ rootDir });
    const run = createShellExecTool({ rootDir, sandbox, jobs, defaultTimeoutMs: 1000 });
    try {
      const hang = process.platform === "win32" ? "ping -n 30 127.0.0.1 > nul" : "sleep 30";
      const started = JSON.parse(await run.execute({ command: hang, background: true })) as Record<string, unknown>;
      assert.equal(started["background"], true);
      assert.equal(jobs.size, 1);
      await assert.rejects(run.execute({ command: hang, background: true }), /上限/);

      jobs.terminate(String(started["jobId"]));
      const ended = await jobs.wait(String(started["jobId"]), 10_000);
      assert.equal(ended.status, "terminated");

      const legacy = createShellExecTool({ rootDir, sandbox, jobs, timeoutBehavior: "kill", defaultTimeoutMs: 200 });
      await assert.rejects(legacy.execute({ command: hang }), /超时|timeout/i);
    } finally {
      await jobs.dispose();
      // Windows 的 taskkill 可能在超时返回后才释放子进程的工作目录。
      await rm(rootDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("list_jobs 列出全部任务，kill_job 终止运行中任务并返回最新状态", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-jobs-tools-"));
    const jobs = new ShellJobRegistry({ maxJobs: 3, logDir: join(rootDir, "logs") });
    const sandbox = createLocalSandboxService({ rootDir });
    const run = createShellExecTool({ rootDir, sandbox, jobs, defaultTimeoutMs: 1000 });
    const listTool = createListJobsTool({ jobs });
    const killTool = createKillJobTool({ jobs });
    try {
      const hang = process.platform === "win32" ? "ping -n 30 127.0.0.1 > nul" : "sleep 30";
      const started = JSON.parse(
        await run.execute({ command: hang, background: true })
      ) as Record<string, unknown>;
      const jobId = String(started["jobId"]);

      const listed = JSON.parse(await listTool.execute({})) as {
        total: number;
        jobs: Array<Record<string, unknown>>;
      };
      assert.equal(listed.total, 1);
      const row = listed.jobs[0]!;
      assert.equal(row["jobId"], jobId);
      assert.equal(row["command"], hang);
      assert.equal(row["status"], "running");
      assert.equal(typeof row["startedAt"], "string");
      await assert.rejects(() => listTool.execute({ unexpected: true }), /未知字段/);

      const killed = JSON.parse(await killTool.execute({ jobId })) as Record<string, unknown>;
      assert.ok(killed["status"] === "terminated" || killed["status"] === "running");
      const ended = await jobs.wait(jobId, 10_000);
      assert.equal(ended.status, "terminated");
      const afterKill = JSON.parse(await listTool.execute({})) as {
        jobs: Array<Record<string, unknown>>;
      };
      assert.equal(afterKill.jobs.find((job) => job["jobId"] === jobId)?.["status"], "terminated");

      // 对已结束任务调用 kill_job 是安全的
      const again = JSON.parse(await killTool.execute({ jobId })) as Record<string, unknown>;
      assert.equal(again["status"], "terminated");
      assert.match(String(again["message"]), /无需终止|已结束/);
      await assert.rejects(() => killTool.execute({ jobId: "job_missing" }), /不存在/);

      const quick = JSON.parse(
        await run.execute({ command: "echo done", background: true })
      ) as Record<string, unknown>;
      const quickId = String(quick["jobId"]);
      const quickDone = await jobs.wait(quickId, 10_000);
      assert.equal(quickDone.status, "completed");
      await jobs.flush();
      const all = JSON.parse(await listTool.execute({})) as {
        jobs: Array<Record<string, unknown>>;
      };
      const quickRow = all.jobs.find((job) => job["jobId"] === quickId);
      assert.equal(quickRow?.["exitCode"], 0);
      assert.match(String(quickRow?.["logPath"]), /logs/);
    } finally {
      await jobs.dispose();
      await rm(rootDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

describe("网页抓取加固", () => {
  it("HTML 转 Markdown 保留标题、列表、链接与代码块", () => {
    const md = htmlToMarkdown(
      "<html><head><title>T</title><style>p{}</style></head><body>" +
        "<h2>标题</h2><p>第一段 <strong>加粗</strong> 与 <a href=\"https://example.com/a\">链接</a></p>" +
        "<ul><li>项一</li><li>项二</li></ul><pre><code>const a = 1;\n  const b = 2;</code></pre>" +
        "<blockquote>引用</blockquote><script>alert(1)</script></body></html>"
    );
    assert.match(md, /^## 标题/);
    assert.match(md, /第一段 \*\*加粗\*\* 与 \[链接\]\(https:\/\/example\.com\/a\)/);
    assert.match(md, /- 项一\n- 项二/);
    assert.match(md, /```\nconst a = 1;\n  const b = 2;\n```/);
    assert.match(md, /> 引用/);
    assert.doesNotMatch(md, /alert\(1\)/);
  });

  it("路径不存在时给出相近名称建议", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-suggest-"));
    try {
      await writeFile(join(rootDir, "bootstrap.ts"), "x", "utf8");
      await writeFile(join(rootDir, "catalog.ts"), "x", "utf8");
      assert.equal(await suggestNearbyPaths(rootDir, "bootstrapp.ts"), "bootstrap.ts");
      assert.equal(await suggestNearbyPaths(rootDir, "Catalog.ts"), "catalog.ts");
      assert.equal(await suggestNearbyPaths(rootDir, "zzzzzzzz.ts"), undefined);
      assert.equal(await suggestNearbyPaths(rootDir, "missing-dir/a.ts"), undefined);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});

describe("会话格式迁移链", () => {
  it("按版本逐级迁移，更高版本与缺少迁移步骤时拒绝", () => {
    const migrator = createSessionEventMigrator(
      new Map([[1, (event) => ({ ...event, message: { role: "user", content: String(event["text"] ?? "") } })]])
    );
    const current = migrator.migrateTo({ formatVersion: 1, text: "hi" }, 1, 2);
    assert.equal(current["formatVersion"], 2);
    assert.deepEqual(current["message"], { role: "user", content: "hi" });
    assert.deepEqual(migrator.migrateTo({ formatVersion: 2 }, 2, 2), { formatVersion: 2 });
    assert.throws(() => migrator.migrateTo({ formatVersion: 3 }, 3, 2), /高于/);
    assert.throws(() => migrator.migrateTo({ formatVersion: 0 }, 0, 2), /缺少/);
  });
});

describe("就近指令提示", () => {
  it("读写子目录文件时提示该目录的 AGENTS.md，且只提示一次", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-nested-"));
    await mkdir(join(rootDir, "pkg"), { recursive: true });
    await writeFile(join(rootDir, "pkg", "AGENTS.md"), "该目录必须使用 Tab 缩进。", "utf8");
    await writeFile(join(rootDir, "pkg", "a.ts"), "x", "utf8");
    const runtime = new PluginRuntime(silent);
    try {
      const probe = eventProbePlugin();
      await runtime.startAll([
        { plugin: createAgentInstructionRegistryPlugin() },
        { plugin: createNestedRulesPlugin(rootDir), config: { rootDir } },
        { plugin: probe.plugin }
      ]);
      const instructions = runtime.getService(AgentInstructionRegistryKey);
      await probe.emit("agent:tool:result", {
        sessionId: "s1",
        callId: "n1",
        toolName: "read_file",
        args: { path: "pkg/a.ts" },
        ok: true,
        executed: true
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      const lines = await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000);
      assert.equal(lines.length, 1);
      assert.match(lines[0]!, /目录 "pkg\/" 的 AGENTS\.md/);
      assert.match(lines[0]!, /Tab 缩进/);

      await probe.emit("agent:tool:result", {
        callId: "n2",
        toolName: "edit_file",
        args: { path: "pkg/a.ts" },
        ok: true,
        executed: true
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal((await instructions.collect({ sessionId: "s1", mode: "build", input: "x" }, 4000)).length, 0);
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});

describe("工作区文件管理", () => {
  it("复制二进制、按哈希比对、递归建目录，拒绝越界和覆盖", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-copy-"));
    const runtime = new PluginRuntime(silent);
    try {
      const bytes = Buffer.from([0, 255, 128, 7]);
      await writeFile(join(rootDir, "a.bin"), bytes);
      await runtime.startAll([
        { plugin: approvalPlugin([]) },
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir, protectedSourceDirs: ["locked"] } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesReadToolPlugin(), config: { rootDir } },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir } }
      ]);
      const executor = runtime.getService(ToolExecutorKey);
      const call = (name: string, args: Record<string, unknown>) =>
        executor.execute({ id: name, name, rawArguments: JSON.stringify(args) });
      const path = "a.bin";
      const targetPath = "output/副本.bin";
      for (const invalid of ["../escape.bin", ".env", ".git/config", "locked/a", path]) {
        assert.equal((await call("copy_file", { path, targetPath: invalid })).ok, false, invalid);
      }
      assert.equal((await call("copy_file", { path, targetPath })).ok, true);
      assert.deepEqual(await readFile(join(rootDir, targetPath)), bytes);
      assert.equal(JSON.parse((await call("compare_files", { path, targetPath })).output).identical, true);
      await writeFile(join(rootDir, path), "1234");
      assert.equal(JSON.parse((await call("compare_files", { path, targetPath })).output).identical, false);
      assert.equal((await call("copy_file", { path, targetPath })).ok, false);
      assert.deepEqual(await readFile(join(rootDir, targetPath)), bytes);
      assert.equal((await call("read_file", { path: targetPath })).ok, false);
      assert.match((await call("move_file", { path: targetPath, targetPath: "b" })).output, /read_file/);
      assert.equal((await call("file_info", { path: targetPath, sha256: true })).ok, true);
      assert.match((await call("write_file", { path: targetPath, content: "x" })).output, /read_file/);
      assert.equal((await call("move_file", { path: targetPath, targetPath: "b" })).ok, true);
      assert.deepEqual(await readFile(join(rootDir, "b")), bytes);
      const dir = { path: "nested/empty" };
      assert.equal((await call("create_directory", dir)).ok, true);
      assert.equal((await call("create_directory", dir)).ok, true);
      runtime.getService(ModeServiceKey).setMode("plan");
      assert.equal(JSON.parse((await call("file_info", dir)).output).type, "directory");
      const info = JSON.parse((await call("file_info", { path, sha256: true })).output);
      assert.equal(info.sizeBytes, 4);
      assert.match(info.sha256, /^03ac6742[0-9a-f]{56}$/);
      assert.equal((await call("copy_file", { path, targetPath: "other" })).ok, false);
      assert.equal((await call("create_directory", { path: "other" })).ok, false);
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("双路径按最严格的规则审批，移动既有文件须先读并明确确认", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-move-"));
    const runtime = new PluginRuntime(silent);
    const requests: ApprovalRequest[] = [];
    try {
      await writeFile(join(rootDir, "a.txt"), "hello");
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: approvalPlugin(requests) },
        { plugin: createModePolicyPlugin(), config: { rootDir, permissionRules: [
          { tool: "*", effect: "allow" },
          { tool: "copy_file", path: "review/**", effect: "ask" },
          { tool: "*", path: "secret/**", effect: "deny" }
        ] } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesReadToolPlugin(), config: { rootDir } },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir } }
      ]);
      const executor = runtime.getService(ToolExecutorKey);
      const call = (name: string, path: string, targetPath?: string) =>
        executor.execute({ id: name, name, rawArguments: JSON.stringify({ path, targetPath }) });
      assert.match((await call("copy_file", "a.txt", "x/../secret/a")).output, /permissionRules/);
      assert.match((await call("copy_file", "secret/a", "review/a")).output, /permissionRules/);
      assert.equal(requests.length, 0);
      assert.equal((await call("copy_file", "a.txt", "review/a")).ok, true);
      assert.equal(requests[0]?.targetScope, "a.txt → review/a");
      assert.equal(requests[0]?.requireExplicitConfirm, true);
      assert.match((await call("move_file", "a.txt", "b.txt")).output, /read_file/);
      assert.equal((await call("read_file", "a.txt")).ok, true);
      assert.equal((await call("move_file", "a.txt", "review/a")).ok, false);
      assert.equal(await readFile(join(rootDir, "a.txt"), "utf8"), "hello");
      const moved = await call("rename_file", "a.txt", "b.txt");
      assert.equal(moved.ok, true, moved.output);
      assert.equal(requests.at(-1)?.targetScope, "a.txt → b.txt");
      assert.equal(requests.at(-1)?.requireExplicitConfirm, true);
      assert.equal(await readFile(join(rootDir, "b.txt"), "utf8"), "hello");
      await assert.rejects(readFile(join(rootDir, "a.txt")), { code: "ENOENT" });
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("批量建目录、复制和移动混合文件/目录，保留二进制和空目录；每个源文件都要先读取", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-batch-"));
    const runtime = new PluginRuntime(silent);
    const requests: ApprovalRequest[] = [];
    const bytes = Buffer.from([0, 1, 255]);
    try {
      await runtime.startAll([
        { plugin: approvalPlugin(requests) },
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesReadToolPlugin(), config: { rootDir } },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir, enabledTools: ["copy_file", "move_file", "create_directory"] } }
      ]);
      const registry = runtime.getService(ToolRegistryKey);
      assert.equal(registry.get("write_file"), undefined);
      const executor = runtime.getService(ToolExecutorKey);
      const call = (name: string, args: Record<string, unknown>) =>
        executor.execute({ id: name, name, rawArguments: JSON.stringify(args) });
      const paths = ["源/empty", "other/folder"];
      assert.equal((await call("create_directory", { paths })).ok, true);
      await writeFile(join(rootDir, "源/test.bin"), bytes);
      await writeFile(join(rootDir, "file.txt"), "hello");
      const items = [{ path: "源", targetPath: "out/副本" }, { path: "file.txt", targetPath: "out/file.txt" }];
      const copied = await call("copy_file", { items });
      assert.equal(copied.ok, true, copied.output);
      assert.deepEqual(await readdir(join(rootDir, "out/副本/empty")), []);
      assert.deepEqual(await readFile(join(rootDir, "out/副本/test.bin")), bytes);
      assert.equal(await readFile(join(rootDir, "out/file.txt"), "utf8"), "hello");
      assert.equal((await call("read_file", { path: "file.txt" })).ok, true);
      const moves = items.map(({ path }) => ({ path, targetPath: "moved/" + path }));
      assert.match((await call("move_file", { items: moves })).output, /read_file/);
      assert.equal(requests.length, 0);
      assert.equal((await call("file_info", { path: "源/test.bin", sha256: true })).ok, true);
      const moved = await call("move_file", { items: moves });
      assert.equal(moved.ok, true, moved.output);
      assert.equal(requests.length, 1);
      assert.equal(requests[0]?.requireExplicitConfirm, true);
      assert.equal(requests[0]?.targetScope, "源 → moved/源；file.txt → moved/file.txt");
      assert.deepEqual(await readdir(join(rootDir, "moved/源/empty")), []);
      assert.deepEqual(await readFile(join(rootDir, "moved/源/test.bin")), bytes);
      assert.equal(await readFile(join(rootDir, "moved/file.txt"), "utf8"), "hello");
      await assert.rejects(readdir(join(rootDir, "源")), { code: "ENOENT" });
      await assert.rejects(readFile(join(rootDir, "file.txt")), { code: "ENOENT" });
      runtime.getService(ModeServiceKey).setMode("plan");
      for (const name of ["copy_file", "move_file"]) {
        assert.equal((await call(name, { items: [{ path: "out", targetPath: "forbidden" }] })).ok, false);
      }
      assert.equal((await call("create_directory", { paths: ["forbidden"] })).ok, false);
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("整批预检拒绝嵌套、覆盖、链接、状态目录、敏感文件和任一后代禁用规则；审批后复查清单", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-preflight-"));
    const runtime = new PluginRuntime(silent);
    const requests: ApprovalRequest[] = [];
    try {
      for (const path of ["tree", "protected", "secret", "project", "junction", "review"]) {
        await mkdir(join(rootDir, path));
      }
      await writeFile(join(rootDir, "a.txt"), "a");
      await writeFile(join(rootDir, "tree/child"), "b");
      await writeFile(join(rootDir, "secret/.env"), "x");
      await writeFile(join(rootDir, "project/a.eprj3"), "x");
      await writeFile(join(rootDir, "protected/locked"), "x");
      await symlink(join(rootDir, "tree"), join(rootDir, "junction/link"), process.platform === "win32" ? "junction" : "dir");
      await runtime.startAll([
        { plugin: approvalPlugin(requests) },
        { plugin: createModeManagerPlugin(), config: buildMode },
        { plugin: createModePolicyPlugin(), config: { rootDir, workspaceStateDir: ".host",
          protectedSourceDirs: ["locked", "protected/locked"], permissionRules: [
            { tool: "*_file", path: "**/*.eprj3", effect: "deny" },
            { tool: "copy_file", path: "review/dir/child", effect: "ask" }
          ] } },
        { plugin: createToolsPlugin() },
        { plugin: createFilesWriteToolPlugin(), config: { rootDir, workspaceStateDir: ".host" } }
      ]);
      const executor = runtime.getService(ToolExecutorKey);
      const call = (name: string, args: Record<string, unknown>) =>
        executor.execute({ id: name, name, rawArguments: JSON.stringify(args) });
      const first = { path: "a.txt", targetPath: "result/a" };
      for (const item of [
        { path: "tree", targetPath: "result/a" },
        { path: "tree", targetPath: "result/a/sub" },
        { path: "tree", targetPath: "tree/subdir" },
        { path: "tree", targetPath: "a.txt" },
        { path: "tree", targetPath: "locked/out" },
        { path: "tree", targetPath: "junction/link/out" },
        { path: "tree", targetPath: "x/../alias" },
        { path: "tree", targetPath: ".host/config" },
        { path: "tree", targetPath: ".lincode/log" },
        { path: "tree", targetPath: ".git/config" },
        { path: "tree", targetPath: "off.eprj3" },
        ...["secret", "protected", "project", "junction", "junction/link/child", ".", "missing"].map((path) =>
          ({ path, targetPath: "other" }))
      ]) {
        const result = await call("copy_file", { items: [first, item] });
        assert.equal(result.ok, false, JSON.stringify(item));
        await assert.rejects(readdir(join(rootDir, "result")), { code: "ENOENT" });
      }
      for (const args of [{ ...first, items: [first] }, { items: [] }, { items: [first, { path: "tree" }] }]) {
        assert.equal((await call("copy_file", args)).ok, false);
      }
      assert.equal((await call("create_directory", { paths: ["result", "a.txt"] })).ok, false);
      assert.equal((await call("create_directory", { paths: ["result", "locked/new"] })).ok, false);
      await assert.rejects(readdir(join(rootDir, "result")), { code: "ENOENT" });
      assert.equal(requests.length, 0);
      const transfer = { path: "tree", targetPath: "review/dir" };
      const policy = runtime.getService(PolicyServiceKey);
      assert.equal((await policy.evaluate("copy_file", transfer)).decision, "allow");
      assert.equal(requests[0]?.requireExplicitConfirm, true);
      await writeFile(join(rootDir, "tree/late.eprj3"), "late change");
      const tool = runtime.getService(ToolRegistryKey).get("copy_file")!;
      await assert.rejects(tool.execute(transfer), /审批期间/);
      assert.deepEqual(await readdir(join(rootDir, "review")), []);
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("写入工具白名单拒绝未知或重复项，空数组不注册任何工具", async () => {
    const plugin = createFilesWriteToolPlugin();
    for (const enabledTools of [["unknown"], ["copy_file", "copy_file"], "move_file"]) {
      assert.throws(() => plugin.validateConfig!({ enabledTools }), /enabledTools/);
    }
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModePolicyPlugin() }, { plugin: createToolsPlugin() },
        { plugin, config: { enabledTools: [] } }
      ]);
      const registry = runtime.getService(ToolRegistryKey);
      for (const name of ["create_directory", "copy_file", "move_file", "write_file"]) assert.equal(registry.get(name), undefined);
    } finally {
      await runtime.shutdown();
    }
  });

  it("policy-mode 在 Plan 模式放行后台任务查询、工具检索与大输出回取，且核心只读工具声明 readOnly 元数据", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-readonly-meta-"));
    const runtime = new PluginRuntime(silent);
    try {
      await runtime.startAll([
        { plugin: createModeManagerPlugin(), config: { defaultMode: "plan", defaultPermission: "allow-all" } },
        { plugin: createModePolicyPlugin(), config: { rootDir } },
        { plugin: createToolsPlugin() },
        { plugin: createCodeSearchToolPlugin(), config: { rootDir } },
        { plugin: createDocumentToolPlugin(), config: { rootDir } }
      ]);
      const policy = runtime.getService(PolicyServiceKey);
      for (const toolName of ["job_output", "wait_for_job", "list_jobs", "discover_tools", "read_tool_output"]) {
        assert.equal(
          (await policy.evaluate(toolName, {})).decision,
          "allow",
          `${toolName} 应在 Plan 模式被放行`
        );
      }

      const registry = runtime.getService(ToolRegistryKey);
      for (const toolName of ["glob", "grep", "read_document", "discover_tools", "read_tool_output"]) {
        assert.equal(
          registry.get(toolName)?.metadata?.readOnly,
          true,
          `${toolName} 应声明 metadata.readOnly=true`
        );
      }

      // kill_job 属于写类工具：Plan 模式拒绝，Build 模式放行
      assert.equal((await policy.evaluate("kill_job", { jobId: "j1" })).decision, "deny");
      runtime.getService(ModeServiceKey).setMode("build");
      assert.equal((await policy.evaluate("kill_job", { jobId: "j1" })).decision, "allow");
    } finally {
      await runtime.shutdown();
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
