import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import type { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { SubagentServiceKey, WebServerServiceKey } from "../../src/contracts/services.ts";

interface SseEvent {
  event: string;
  data: unknown;
}

/** 极简 SSE 客户端：解析 event/data 帧并支持条件等待 */
function createSseCollector() {
  const events: SseEvent[] = [];
  const controller = new AbortController();
  let done = false;

  const start = async (url: string): Promise<void> => {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf("\n\n");
          let eventName = "message";
          let dataText = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) eventName = line.slice(7);
            else if (line.startsWith("data: ")) dataText += line.slice(6);
          }
          if (dataText !== "") {
            try {
              events.push({ event: eventName, data: JSON.parse(dataText) });
            } catch {
              /* 忽略非法帧 */
            }
          }
        }
      }
    } catch {
      // 停机时服务端强制销毁连接属预期行为
    } finally {
      done = true;
    }
  };

  const waitFor = async (
    predicate: (ev: SseEvent) => boolean,
    timeoutMs = 10_000,
    label = "事件"
  ): Promise<SseEvent> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = events.find(predicate);
      if (found) return found;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(
      `等待 SSE ${label} 超时，已收到: ${events.map((e) => e.event).join(", ")}`
    );
  };

  return { events, start, waitFor, stop: () => controller.abort(), isDone: () => done };
}

describe("P16 端到端集成测试 (真实 HTTP + SSE + Web 审批写入 + 会话分叉)", () => {
  it("完整验证 Web 控制面链路并干净停机释放端口", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-p16-e2e-"));
    const sse = createSseCollector();
    let runtime: PluginRuntime | undefined;
    let baseUrl = "";
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-mock",
              config: {
                replies: [
                  {
                    content: "",
                    reasoningContent: "检查目标文件与写入内容。",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-web-1",
                        name: "write_file",
                        rawArguments: JSON.stringify({
                          path: "hello-web.txt",
                          content: "hello from web ui\n"
                        })
                      }
                    ]
                  },
                  "文件写入完成。"
                ]
              }
            },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "ask" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "approval-tui" },
            { id: "tools" },
            { id: "tool-files-read", config: { rootDir: dir } },
            { id: "tool-files-write", config: { rootDir: dir } },
            { id: "storage-jsonl", config: { dir: join(dir, "sessions"), sessionId: "web-e2e" } },
            { id: "session-manager" },
            { id: "task-plan" },
            { id: "trajectory" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, approvalTimeoutMs: 30000, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const web = runtime.getService(WebServerServiceKey);
      const info = web.getInfo();
      const token = web.getAuthToken();
      baseUrl = info.url.replace(/\/$/, "");
      assert.equal(info.running, true);
      assert.ok(info.port > 0);
      assert.ok(token.length >= 32);

      const authHeaders = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      };
      const api = async (path: string, init?: RequestInit): Promise<Response> =>
        fetch(`${baseUrl}${path}`, {
          ...init,
          headers: { ...authHeaders, ...(init?.headers ?? {}) }
        });

      // 1. 鉴权边界：无 Token 401，health 免鉴权 200
      const noAuth = await fetch(`${baseUrl}/api/state`);
      assert.equal(noAuth.status, 401);
      await noAuth.text();
      const health = await fetch(`${baseUrl}/api/health`);
      assert.equal(health.status, 200);
      const healthBody = (await health.json()) as { ok: boolean; version: string };
      assert.equal(healthBody.ok, true);
      assert.ok(!JSON.stringify(healthBody).includes(token));

      // 跨站 Origin 拒绝 403
      const csrf = await fetch(`${baseUrl}/api/state`, {
        headers: { ...authHeaders, Origin: "http://evil.example.com" }
      });
      assert.equal(csrf.status, 403);
      await csrf.text();

      // 2. 签发一次性 SSE 票据并建立事件流
      const ticketRes = await api("/api/auth/sse-ticket", { method: "POST" });
      assert.equal(ticketRes.status, 200);
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      // 错误票据 401；正确票据可建立连接且一次性消费
      const badTicket = await fetch(`${baseUrl}/api/events?ticket=${ticket}`);
      const wrongTicket = await fetch(`${baseUrl}/api/events?ticket=deadbeef`);
      assert.equal(wrongTicket.status, 401);
      await wrongTicket.text();
      assert.equal(badTicket.status, 200);
      // 关闭这条探测连接，改用收集器连接（票据已消费，二次使用应 401）
      const reused = await fetch(`${baseUrl}/api/events?ticket=${ticket}`);
      assert.equal(reused.status, 401);
      await reused.text();
      await badTicket.body!.cancel();

      const ticketRes2 = await api("/api/auth/sse-ticket", { method: "POST" });
      const { ticket: ticket2 } = (await ticketRes2.json()) as { ticket: string };
      const ssePromise = sse.start(`${baseUrl}/api/events?ticket=${ticket2}`);
      // 等待 SSE 连接真正接入 Hub，避免错过后续广播事件
      const connectDeadline = Date.now() + 5000;
      while (web.getInfo().connectedClients === 0 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(web.getInfo().connectedClients >= 1, "SSE 客户端应已接入");

      // 3. 触发 write_file 工具调用回合
      const turnRes = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "请写入 hello-web.txt" })
      });
      assert.equal(turnRes.status, 202);
      const turnBody = (await turnRes.json()) as { accepted: boolean; sessionId: string };
      assert.equal(turnBody.accepted, true);
      assert.equal(turnBody.sessionId, "web-e2e");

      const reasoningEv = await sse.waitFor(
        (ev) => ev.event === "agent:reasoning:delta",
        10_000,
        "agent:reasoning:delta"
      );
      assert.equal(
        (reasoningEv.data as { delta: string; step: number }).delta,
        "检查目标"
      );
      assert.equal((reasoningEv.data as { step: number }).step, 1);

      // 4. 捕获 approval:pending（含 diffLines 与 approvalId）
      const pendingEv = await sse.waitFor(
        (ev) => ev.event === "approval:pending",
        10_000,
        "approval:pending"
      );
      const pending = pendingEv.data as {
        approvalId: string;
        toolName: string;
        diffLines: string[];
      };
      assert.equal(pending.toolName, "write_file");
      assert.ok(pending.approvalId.length > 0);
      assert.ok(pending.diffLines.length > 0);

      // 运行中并发回合应 409
      const conflict = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "并发回合" })
      });
      assert.equal(conflict.status, 409);
      await conflict.text();

      // 5. 提交批准决策
      const decision = await api(`/api/approvals/${pending.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true })
      });
      assert.equal(decision.status, 200);
      // 重复决策 404
      const decisionAgain = await api(`/api/approvals/${pending.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true })
      });
      assert.equal(decisionAgain.status, 404);
      await decisionAgain.text();

      // 6. 捕获审批结案与回合完成事件链
      const resolvedEv = await sse.waitFor(
        (ev) =>
          ev.event === "approval:resolved" &&
          (ev.data as { approvalId: string }).approvalId === pending.approvalId,
        10_000,
        "approval:resolved"
      );
      assert.equal((resolvedEv.data as { approved: boolean }).approved, true);
      assert.equal((resolvedEv.data as { reason: string }).reason, "user");
      await sse.waitFor(
        (ev) => ev.event === "agent:tool:end" && (ev.data as { ok: boolean }).ok === true,
        10_000,
        "agent:tool:end"
      );
      await sse.waitFor((ev) => ev.event === "agent:text:delta", 10_000, "agent:text:delta");
      await sse.waitFor((ev) => ev.event === "agent:turn:end", 10_000, "agent:turn:end");

      // 7. 磁盘真实写入 + /api/state 聚合快照（等待 api-router .finally() 清理 activeTurnController）
      const written = await readFile(join(dir, "hello-web.txt"), "utf-8");
      assert.equal(written, "hello from web ui\n");
      let snapshot!: {
        sessionId: string;
        mode: string;
        isRunning: boolean;
        fileDiffs: { path: string }[];
        pendingApprovals: unknown[];
      };
      const idleDeadline1 = Date.now() + 2_000;
      while (true) {
        const stateRes = await api("/api/state");
        assert.equal(stateRes.status, 200);
        snapshot = (await stateRes.json()) as typeof snapshot;
        if (!snapshot.isRunning || Date.now() >= idleDeadline1) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(snapshot.sessionId, "web-e2e");
      assert.equal(snapshot.mode, "build");
      assert.equal(snapshot.isRunning, false);
      assert.equal(snapshot.pendingApprovals.length, 0);
      assert.ok(snapshot.fileDiffs.some((d) => d.path.includes("hello-web.txt")));

      // 8. 会话分叉
      const forkRes = await api(`/api/sessions/${snapshot.sessionId}/fork`, {
        method: "POST",
        body: JSON.stringify({})
      });
      assert.equal(forkRes.status, 200);
      const fork = (await forkRes.json()) as {
        sourceSessionId: string;
        sessionId: string;
        messages: unknown[];
      };
      assert.equal(fork.sourceSessionId, "web-e2e");
      assert.notEqual(fork.sessionId, "web-e2e");
      assert.ok(fork.messages.length > 0);

      // 9. 停机：存在活跃 SSE 连接时仍应快速干净退出并释放端口
      const stopStarted = Date.now();
      await runtime.shutdown();
      assert.ok(Date.now() - stopStarted < 5000, "shutdown 应快速完成，无句柄挂起");
      await ssePromise;
      assert.equal(sse.isDone(), true);
      assert.equal(runtime.hasService(WebServerServiceKey), false);
      await assert.rejects(fetch(`${baseUrl}/api/health`));
      baseUrl = "";
    } finally {
      sse.stop();
      // 断言中途失败时兜底停机，避免测试进程残留句柄
      if (baseUrl !== "" && runtime) {
        await runtime.shutdown().catch(() => {});
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("P18 Web/TUI 对齐：tool-question 问答闭环、会话审批记忆、Key 配置、压缩与导出", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-p18-e2e-"));
    const prevDeepSeekKey = process.env["DEEPSEEK_API_KEY"];
    const sse = createSseCollector();
    let runtime: PluginRuntime | undefined;
    let baseUrl = "";
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-mock",
              config: {
                replies: [
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-q-1",
                        name: "question",
                        rawArguments: JSON.stringify({
                          questions: [
                            {
                              header: "风格",
                              question: "请选择输出语言",
                              options: [{ label: "中文" }, { label: "English" }]
                            }
                          ]
                        })
                      }
                    ]
                  },
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-w-1",
                        name: "write_file",
                        rawArguments: JSON.stringify({ path: "a.txt", content: "first\n" })
                      }
                    ]
                  },
                  {
                    content: "",
                    finishReason: "tool_calls",
                    toolCalls: [
                      {
                        id: "call-w-2",
                        name: "write_file",
                        rawArguments: JSON.stringify({ path: "b.txt", content: "second\n" })
                      }
                    ]
                  },
                  "已完成问答与两次写入。"
                ]
              }
            },
            { id: "commands" },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "ask" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "approval-tui" },
            { id: "tools" },
            { id: "tool-files-read", config: { rootDir: dir } },
            { id: "tool-files-write", config: { rootDir: dir } },
            { id: "tool-question" },
            { id: "storage-jsonl", config: { dir: join(dir, "sessions"), sessionId: "p18-web" } },
            { id: "session-manager" },
            { id: "task-plan" },
            { id: "context-basic" },
            { id: "compaction-basic", config: { enableLlmSummary: false } },
            { id: "subagent" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, approvalTimeoutMs: 30000, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const web = runtime.getService(WebServerServiceKey);
      const token = web.getAuthToken();
      baseUrl = web.getInfo().url.replace(/\/$/, "");
      const api = async (path: string, init?: RequestInit): Promise<Response> =>
        fetch(`${baseUrl}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(init?.headers ?? {})
          }
        });

      const ticketRes = await api("/api/auth/sse-ticket", { method: "POST" });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      const ssePromise = sse.start(`${baseUrl}/api/events?ticket=${ticket}`);
      const connectDeadline = Date.now() + 5000;
      while (web.getInfo().connectedClients === 0 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }

      // 1. 静态资源白名单与 CSP 校验
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.headers.get("content-security-policy") ?? "", /default-src 'self'/);
      const htmlText = await htmlRes.text();
      assert.ok(htmlText.includes("prompt-dock"));

      // 2. 启动回合：先触发 tool-question -> 提交答案 -> 第一次 write_file 以 session 记忆批准 -> 第二次自动放行
      const turnRes = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ input: "开始 P18 全链路测试" })
      });
      assert.equal(turnRes.status, 202);
      await turnRes.text();

      const qPendingEv = await sse.waitFor(
        (ev) => ev.event === "question:pending",
        10_000,
        "question:pending"
      );
      const qPending = qPendingEv.data as { questionId: string; questions: unknown[] };
      assert.equal(qPending.questions.length, 1);

      const directExport = "/api/session/export?id=p18-web&format=transcript";
      const unauthorizedExport = await fetch(`${baseUrl}${directExport}`);
      assert.equal(unauthorizedExport.status, 401);
      await unauthorizedExport.text();
      const runningExport = await api(directExport);
      assert.equal(runningExport.status, 200);
      const snapshot = (await runningExport.json()) as {
        info: { id: string };
        messages: Array<{ text?: string; content?: Array<{ type: string; state?: { status: string } }> }>;
      };
      assert.equal(snapshot.info.id, "p18-web");
      assert.equal(snapshot.messages[0]?.text, "开始 P18 全链路测试");
      assert.equal(snapshot.messages[1]?.content?.find((part) => part.type === "tool")?.state?.status, "pending");

      // 运行中支持切换与新建会话（后台会话保持运行，不返回 409）
      const switchWhileRunning = await api("/api/sessions/other/switch", { method: "POST" });
      assert.equal(switchWhileRunning.status, 200);
      await switchWhileRunning.text();
      const commandWhileRunning = await api("/api/commands/execute", {
        method: "POST",
        body: JSON.stringify({ line: "/new" })
      });
      assert.equal(commandWhileRunning.status, 200);
      await commandWhileRunning.text();

      const bgStateRes = await api("/api/state");
      assert.equal(bgStateRes.status, 200);
      const bgState = (await bgStateRes.json()) as {
        isRunning: boolean;
        runningSessionIds: string[];
        pendingQuestionSessionIds: string[];
      };
      assert.equal(bgState.isRunning, false);
      assert.ok(bgState.runningSessionIds.includes("p18-web"));
      assert.ok(bgState.pendingQuestionSessionIds.includes("p18-web"));

      const switchBack = await api("/api/sessions/p18-web/switch", { method: "POST" });
      assert.equal(switchBack.status, 200);
      await switchBack.text();
      const backStateRes = await api("/api/state");
      const backState = (await backStateRes.json()) as {
        isRunning: boolean;
        pendingQuestions: unknown[];
      };
      assert.equal(backState.isRunning, true);
      assert.equal(backState.pendingQuestions.length, 1);

      // 同一会话内并发发起 turn 仍应返回 409
      const sameSessionTurn = await api("/api/chat/turn", {
        method: "POST",
        body: JSON.stringify({ sessionId: "p18-web", input: "同会话并发" })
      });
      assert.equal(sameSessionTurn.status, 409);
      await sameSessionTurn.text();

      // 空闲会话 B 在 p18-web 后台运行期间仍可执行 /compact 与 /help 命令
      const switchToIdle = await api("/api/sessions/other/switch", { method: "POST" });
      assert.equal(switchToIdle.status, 200);
      await switchToIdle.text();
      const helpOnIdle = await api("/api/commands/execute", {
        method: "POST",
        body: JSON.stringify({ line: "/help" })
      });
      assert.equal(helpOnIdle.status, 200);
      await helpOnIdle.text();
      const compactOnIdle = await api("/api/compact", {
        method: "POST",
        body: JSON.stringify({ force: true })
      });
      assert.equal(compactOnIdle.status, 200);
      await compactOnIdle.text();
      const switchBackAgain = await api("/api/sessions/p18-web/switch", { method: "POST" });
      assert.equal(switchBackAgain.status, 200);
      await switchBackAgain.text();

      const qAnsRes = await api(`/api/questions/${qPending.questionId}/answer`, {
        method: "POST",
        body: JSON.stringify({ answers: [["中文"]] })
      });
      assert.equal(qAnsRes.status, 200);
      await qAnsRes.text();

      await sse.waitFor(
        (ev) => ev.event === "agent:question:answered",
        10_000,
        "agent:question:answered"
      );

      // 第一次 write_file 审批选择 scope: "session"
      const appEv = await sse.waitFor(
        (ev) => ev.event === "approval:pending",
        10_000,
        "approval:pending"
      );
      const approval = appEv.data as { approvalId: string };
      const approveRes = await api(`/api/approvals/${approval.approvalId}/decision`, {
        method: "POST",
        body: JSON.stringify({ approved: true, scope: "session" })
      });
      assert.equal(approveRes.status, 200);
      await approveRes.text();

      // 等待整轮结束（第二次 write_file 应被 session_memory 自动放行）
      await sse.waitFor((ev) => ev.event === "agent:turn:end", 10_000, "agent:turn:end");
      const idleDeadline2 = Date.now() + 2_000;
      while (Date.now() < idleDeadline2) {
        const stRes = await api("/api/state");
        if (stRes.status === 200) {
          const st = (await stRes.json()) as { isRunning?: boolean };
          if (st.isRunning === false) break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(await readFile(join(dir, "a.txt"), "utf-8"), "first\n");
      assert.equal(await readFile(join(dir, "b.txt"), "utf-8"), "second\n");
      assert.equal(
        sse.events.filter((e) => e.event === "approval:pending").length,
        1,
        "第二次 write_file 应复用会话级审批记忆"
      );

      // 3. 验证 /api/compact、/api/tools、/api/sessions/:id/export

      const compactRes = await api("/api/compact", {
        method: "POST",
        body: JSON.stringify({ force: true })
      });
      assert.equal(compactRes.status, 200);
      await compactRes.text();

      const toolsRes = await api("/api/tools");
      assert.equal(toolsRes.status, 200);
      const toolsBody = (await toolsRes.json()) as { tools: Array<{ name: string }> };
      assert.ok(toolsBody.tools.some((t) => t.name === "question"));

      const exportRes = await api("/api/sessions/p18-web/export?format=md");
      assert.equal(exportRes.status, 200);
      const exportBody = (await exportRes.json()) as { content: string };
      assert.ok(exportBody.content.includes("开始 P18 全链路测试"));
      const transcriptRes = await api("/api/sessions/p18-web/export?format=transcript");
      assert.equal(transcriptRes.status, 200);
      const transcriptBody = (await transcriptRes.json()) as { content: string };
      assert.deepEqual(JSON.parse(transcriptBody.content), await (await api(directExport)).json());

      const subRes = await api("/api/subagents");
      assert.equal(subRes.status, 200);
      const subBody = (await subRes.json()) as { runs: unknown[]; budget: unknown };
      assert.ok(Array.isArray(subBody.runs));
      const agents = runtime.getService(SubagentServiceKey);
      const dispose = agents.registerBackend({
        info: { id: "session-test", displayName: "test", description: "test", kind: "builtin", readOnly: true },
        async execute(_, context) {
          context.onProgress?.("busy", { totalTokens: 123, steps: 2, toolCallsExecuted: 1 });
          return { status: "completed", reply: "ok", steps: 2, toolCallsExecuted: 1 };
        }
      });
      const record = await agents.spawn({ backend: "session-test", role: "demo", task: "test", mode: "isolated" });
      await dispose();
      assert.equal(record.ownerSessionId, "p18-web");
      assert.equal(record.progressTokens, 123);
      const readRuns = async () => (await (await api("/api/subagents")).json() as { runs: {runId: string}[] }).runs;
      assert.equal((await readRuns())[0]?.runId, record.runId);
      assert.equal((await api("/api/sessions", { method: "POST", body: "{}" })).status, 200);
      assert.deepEqual(await readRuns(), []);
      assert.deepEqual((await (await api("/api/state")).json() as { subagents: unknown[] }).subagents, []);
      assert.equal((await api("/api/sessions/p18-web/switch", { method: "POST", body: "{}" })).status, 200);
      assert.equal((await readRuns())[0]?.runId, record.runId);

      const cancelAllRes = await api("/api/subagents/cancel-all", { method: "POST" });
      assert.equal(cancelAllRes.status, 200);
      const cancelAllBody = (await cancelAllRes.json()) as { cancelledCount: number };
      assert.equal(cancelAllBody.cancelledCount, 0);

      // P22/P25/P27: 校验拆分的静态 ESM 模块白名单、/api/hooks 与 /api/files 端点
      for (const assetPath of [
        "/composer.js",
        "/formatters.js",
        "/markdown.js",
        "/modal-engine.js",
        "/modals.js",
        "/model-popup.js",
        "/plugins-page.js",
        "/prompt-dock.js",
        "/sessions-drawer.js",
        "/settings-maintenance.js",
        "/settings-panel.js",
        "/sidebar-review.js",
        "/sse-client.js",
        "/state.js",
        "/transcript.js",
        "/updater-client.js"
      ]) {
        const assetRes = await fetch(`${baseUrl}${assetPath}`);
        assert.equal(assetRes.status, 200);
        assert.match(assetRes.headers.get("content-type") ?? "", /text\/javascript/);
      }
      for (const cssPath of [
        "/styles/tokens.css",
        "/styles/layout.css",
        "/styles/plugins.css",
        "/styles/chat.css",
        "/styles/composer.css",
        "/styles/settings.css",
        "/styles/overlays.css"
      ]) {
        const cssRes = await fetch(`${baseUrl}${cssPath}`);
        assert.equal(cssRes.status, 200);
        assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);
      }
      const hooksRes = await api("/api/hooks");
      assert.equal(hooksRes.status, 200);
      const hooksBody = (await hooksRes.json()) as { hooks: unknown[] };
      assert.ok(Array.isArray(hooksBody.hooks));

      const filesRes = await api("/api/files?q=a");
      assert.equal(filesRes.status, 200);
      const filesBody = (await filesRes.json()) as { files: string[] };
      assert.ok(filesBody.files.includes("a.txt"));

      await runtime.shutdown();
      await ssePromise;
      baseUrl = "";
    } finally {
      if (prevDeepSeekKey === undefined) {
        delete process.env["DEEPSEEK_API_KEY"];
      } else {
        process.env["DEEPSEEK_API_KEY"] = prevDeepSeekKey;
      }
      sse.stop();
      if (baseUrl !== "" && runtime) {
        await runtime.shutdown().catch(() => {});
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("统一模型管理 Web API：提供商列表、新增/编辑、探测模型、采纳、切换与删除", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-e2e-models-"));
    const captured: Array<{ url: string; authorization?: string; extra?: string }> = [];
    const modelsServer: Server = createServer((req, res) => {
      captured.push({
        url: req.url ?? "",
        ...(typeof req.headers.authorization === "string"
          ? { authorization: req.headers.authorization }
          : {}),
        ...(typeof req.headers["x-test"] === "string" ? { extra: req.headers["x-test"] } : {})
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "m-alpha", display_name: "Alpha", context_length: 8192 },
            { id: "m-beta", display_name: "Beta", max_output_tokens: 2048 }
          ]
        })
      );
    });
    await new Promise<void>((resolve) => modelsServer.listen(0, "127.0.0.1", resolve));
    const modelsPort = (modelsServer.address() as AddressInfo).port;

    let runtime: PluginRuntime | undefined;
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            {
              id: "model-manager",
              config: {
                configPath: join(dir, "models.json"),
                credentialsPath: join(dir, "credentials.json")
              }
            },
            { id: "policy-readonly" },
            { id: "tools" },
            { id: "session-memory", config: { systemPrompt: "sys" } },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );
      const web = runtime.getService(WebServerServiceKey);
      const token = web.getAuthToken();
      const baseUrl = web.getInfo().url.replace(/\/$/, "");
      const api = async (path: string, init?: RequestInit): Promise<Response> => {
        return fetch(`${baseUrl}${path}`, {
          ...init,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(init?.headers ?? {})
          }
        });
      };
      const providerBaseUrl = `http://127.0.0.1:${modelsPort}/v1`;

      const listRes = await api("/api/models/providers");
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        providers: Array<{ id: string; hasApiKey: boolean }>;
        active: unknown;
      };
      assert.ok(listBody.providers.some((provider) => provider.id === "deepseek"));
      assert.ok(listBody.providers.some((provider) => provider.id === "anthropic"));

      const createRes = await api("/api/models/providers", {
        method: "POST",
        body: JSON.stringify({
          provider: {
            id: "local-gw",
            displayName: "本地网关",
            api: "openai-completions",
            baseUrl: providerBaseUrl,
            models: []
          },
          apiKey: "sk-local-e2e-secret"
        })
      });
      assert.equal(createRes.status, 200);
      const createText = await createRes.text();
      assert.equal(createText.includes("sk-local-e2e-secret"), false);
      const created = JSON.parse(createText) as {
        provider: { id: string; displayName: string; api: string; baseUrl: string; hasApiKey: boolean; apiKeyEnv?: string };
      };
      assert.equal(created.provider.id, "local-gw");
      assert.equal(created.provider.hasApiKey, true);

      // 0 模型自定义提供商也应支持通过 /api/models/key 保存密钥
      if (created.provider.apiKeyEnv) {
        const keyRes = await api("/api/models/key", {
          method: "POST",
          body: JSON.stringify({ envName: created.provider.apiKeyEnv, apiKey: "sk-local-e2e-secret" })
        });
        assert.equal(keyRes.status, 200);
      }

      const modelsRes = await api("/api/models");
      assert.equal(modelsRes.status, 200);
      const modelsBody = (await modelsRes.json()) as {
        presets: Array<{ id: string; providerKind: string; model: string }>;
      };
      assert.ok(modelsBody.presets.some((p) => p.providerKind === "deepseek"));
      assert.ok(modelsBody.presets.every((p) => typeof p.providerKind === "string" && p.providerKind.length > 0));

      const discoverRes = await api("/api/models/discover", {
        method: "POST",
        body: JSON.stringify({ providerId: "local-gw" })
      });
      assert.equal(discoverRes.status, 200);
      const discovered = (await discoverRes.json()) as {
        models: Array<{ id: string; name: string; contextWindow?: number }>;
        total: number;
      };
      assert.equal(discovered.total, 2);
      assert.equal(discovered.models[0]?.id, "m-alpha");
      assert.equal(discovered.models[0]?.contextWindow, 8192);
      assert.equal(captured.at(-1)?.url, "/v1/models");
      assert.equal(captured.at(-1)?.authorization, "Bearer sk-local-e2e-secret");

      const directRes = await api("/api/models/discover", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: providerBaseUrl,
          api: "openai-completions",
          apiKey: "sk-direct-probe",
          headers: { "X-Test": "1" }
        })
      });
      assert.equal(directRes.status, 200);
      assert.equal(captured.at(-1)?.extra, "1");
      assert.equal(captured.at(-1)?.authorization, "Bearer sk-direct-probe");

      const adoptRes = await api("/api/models/providers", {
        method: "POST",
        body: JSON.stringify({
          provider: {
            id: "local-gw",
            displayName: "本地网关",
            api: "openai-completions",
            baseUrl: providerBaseUrl,
            models: [
              { id: "m-alpha", displayName: "Alpha", contextWindow: 8192 },
              { id: "m-beta" }
            ]
          }
        })
      });
      assert.equal(adoptRes.status, 200);
      const adopted = (await adoptRes.json()) as {
        provider: { models: Array<{ id: string }>; hasApiKey: boolean };
      };
      assert.equal(adopted.provider.models.length, 2);
      assert.equal(adopted.provider.hasApiKey, true);

      const switchRes = await api("/api/models/switch", {
        method: "POST",
        body: JSON.stringify({ presetId: "local-gw/m-alpha" })
      });
      assert.equal(switchRes.status, 200);
      const switched = (await switchRes.json()) as { current: { name: string } };
      assert.equal(switched.current.name, "本地网关:m-alpha");

      const editRes = await api("/api/models/providers", {
        method: "POST",
        body: JSON.stringify({
          provider: {
            id: "local-gw",
            displayName: "本地网关二",
            api: "openai-completions",
            baseUrl: providerBaseUrl,
            models: [{ id: "m-alpha", displayName: "Alpha", contextWindow: 8192 }, { id: "m-beta" }]
          }
        })
      });
      assert.equal(editRes.status, 200);
      const afterEdit = (await (await api("/api/models/providers")).json()) as {
        providers: Array<{ id: string; displayName: string; hasApiKey: boolean }>;
      };
      const edited = afterEdit.providers.find((provider) => provider.id === "local-gw");
      assert.equal(edited?.displayName, "本地网关二");
      assert.equal(edited?.hasApiKey, true);
      assert.equal(JSON.stringify(afterEdit).includes("sk-local-e2e-secret"), false);

      const deleteRes = await api("/api/models/providers/local-gw", { method: "DELETE" });
      assert.equal(deleteRes.status, 200);
      const deleted = (await deleteRes.json()) as { deleted: boolean; provider: unknown };
      assert.equal(deleted.deleted, true);
      assert.equal(deleted.provider, null);
      const afterDelete = (await (await api("/api/models/providers")).json()) as {
        providers: Array<{ id: string }>;
      };
      assert.equal(afterDelete.providers.some((provider) => provider.id === "local-gw"), false);
    } finally {
      if (runtime) await runtime.shutdown();
      await new Promise<void>((resolve) => modelsServer.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("POST /api/sessions/batch-delete 批量删除已归档会话并幂等跳过不存在的 ID", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-batch-del-"));
    let runtime: PluginRuntime | undefined;
    try {
      runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "model-mock", config: { replies: ["ok"] } },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "storage-jsonl", config: { dir: join(dir, "sessions"), sessionId: "keep-active" } },
            { id: "session-manager" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } },
            { id: "web-ui", config: { port: 0, rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );
      const web = runtime.getService(WebServerServiceKey);
      const baseUrl = web.getInfo().url.replace(/\/$/, "");
      const headers = {
        Authorization: `Bearer ${web.getAuthToken()}`,
        "Content-Type": "application/json"
      };
      const sessionSvc = runtime.getService((await import("../../src/contracts/services.ts")).SessionServiceKey);
      sessionSvc.append({ role: "user", content: "active msg" });
      await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ sessionId: "arch-1" }) });
      sessionSvc.append({ role: "user", content: "arch 1 msg" });
      await fetch(`${baseUrl}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ sessionId: "arch-2" }) });
      sessionSvc.append({ role: "user", content: "arch 2 msg" });
      await fetch(`${baseUrl}/api/sessions/keep-active/switch`, { method: "POST", headers });

      const batchRes = await fetch(`${baseUrl}/api/sessions/batch-delete`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionIds: ["arch-1", "arch-2", "missing-id"] })
      });
      assert.equal(batchRes.status, 200);
      const body = (await batchRes.json()) as {
        ok: boolean;
        deletedIds: string[];
        notFoundIds: string[];
        deletedCount: number;
      };
      assert.equal(body.ok, true);
      assert.equal(body.deletedCount, 2);
      assert.deepEqual(body.deletedIds.sort(), ["arch-1", "arch-2"]);
      assert.deepEqual(body.notFoundIds, ["missing-id"]);
    } finally {
      if (runtime) await runtime.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("端到端验证 phase、ToolPresentation、agent:tool:progress 与重启后 TaskPlan 历史还原", async () => {
    const { ToolRegistryKey } = await import("../../src/contracts/services.ts");
    const { reportToolProgress } = await import("../../src/runtime/tool-progress.ts");
    const dir = await mkdtemp(join(tmpdir(), "lincode-narrative-e2e-"));
    const sessionsDir = join(dir, "sessions");
    const sse = createSseCollector();
    let runtime1: PluginRuntime | undefined;
    let runtime2: PluginRuntime | undefined;

    const makeConfig = () => ({
      plugins: [
        {
          id: "model-mock",
          config: {
            replies: [
              {
                content: "开始执行工作流并更新计划。",
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "call-plan-1",
                    name: "update_plan",
                    rawArguments: JSON.stringify({
                      goal: "验证叙事链路",
                      steps: [
                        { title: "运行工作流", status: "in_progress" },
                        { title: "输出总结", status: "pending" }
                      ]
                    })
                  },
                  {
                    id: "call-wf-1",
                    name: "demo_workflow",
                    rawArguments: JSON.stringify({ revision: 2 })
                  }
                ]
              },
              "全部完成，结论如下。"
            ]
          }
        },
        { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
        { id: "policy-mode", config: { rootDir: dir } },
        { id: "tools" },
        { id: "task-plan" },
        { id: "storage-jsonl", config: { dir: sessionsDir, sessionId: "narrative-e2e" } },
        { id: "session-manager" },
        { id: "context-basic" },
        { id: "agent-loop", config: { rootDir: dir } },
        { id: "web-ui", config: { port: 0, rootDir: dir } }
      ]
    });

    try {
      runtime1 = await startFromAppConfig(makeConfig(), {
        includeCli: false,
        silentLogger: true,
        rootDir: dir,
        persistPluginState: false
      });
      const registry = runtime1.getService(ToolRegistryKey);
      registry.register({
        name: "demo_workflow",
        description: "演示带进度与展示契约的工作流",
        parameters: {
          type: "object",
          properties: { revision: { type: "number" } },
          additionalProperties: true
        },
        metadata: {
          readOnly: true,
          presentation: {
            visibility: "primary",
            category: "workflow",
            label: "演示工作流",
            formatStart(args) {
              return { title: "设计预检", subtitle: `Rev ${String(args["revision"] ?? 1)}` };
            },
            formatEnd() {
              return { summary: "预检完成" };
            }
          }
        },
        async execute() {
          reportToolProgress({ stage: "阶段一", message: "正在计算", percent: 50 });
          await new Promise((r) => setTimeout(r, 15));
          return "workflow ok";
        }
      });

      const web1 = runtime1.getService(WebServerServiceKey);
      const baseUrl1 = web1.getInfo().url.replace(/\/$/, "");
      const headers1 = {
        Authorization: `Bearer ${web1.getAuthToken()}`,
        "Content-Type": "application/json"
      };
      const ticketRes = await fetch(`${baseUrl1}/api/auth/sse-ticket`, { method: "POST", headers: headers1 });
      const { ticket } = (await ticketRes.json()) as { ticket: string };
      void sse.start(`${baseUrl1}/api/events?ticket=${encodeURIComponent(ticket)}`);
      const connectDeadline = Date.now() + 5000;
      while (web1.getInfo().connectedClients === 0 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }

      const turnRes = await fetch(`${baseUrl1}/api/chat/turn`, {
        method: "POST",
        headers: headers1,
        body: JSON.stringify({ input: "运行演示工作流" })
      });
      assert.equal(turnRes.status, 202);

      const stepCommentary = await sse.waitFor(
        (e) => e.event === "agent:step:end" && (e.data as { step?: number }).step === 1
      );
      assert.equal((stepCommentary.data as { phase?: string }).phase, "commentary");

      const wfStart = await sse.waitFor(
        (e) => e.event === "agent:tool:start" && (e.data as { name?: string }).name === "demo_workflow"
      );
      assert.equal((wfStart.data as { display?: { title?: string } }).display?.title, "设计预检");

      const planStart = await sse.waitFor(
        (e) => e.event === "agent:tool:start" && (e.data as { name?: string }).name === "update_plan"
      );
      assert.equal((planStart.data as { visibility?: string }).visibility, "plumbing");

      const wfProgress = await sse.waitFor(
        (e) => e.event === "agent:tool:progress" && (e.data as { name?: string }).name === "demo_workflow",
        3000,
        "agent:tool:progress"
      );
      assert.equal((wfProgress.data as { stage?: string }).stage, "阶段一");
      assert.equal((wfProgress.data as { percent?: number }).percent, 50);

      const wfEnd = await sse.waitFor(
        (e) => e.event === "agent:tool:end" && (e.data as { name?: string }).name === "demo_workflow"
      );
      assert.equal((wfEnd.data as { display?: { summary?: string } }).display?.summary, "预检完成");

      const stepFinal = await sse.waitFor(
        (e) => e.event === "agent:step:end" && (e.data as { step?: number }).step === 2
      );
      assert.equal((stepFinal.data as { phase?: string }).phase, "final_answer");

      const stateRes1 = await fetch(`${baseUrl1}/api/state`, { headers: headers1 });
      const state1 = (await stateRes1.json()) as {
        toolMeta: Record<string, { visibility?: string }>;
      };
      assert.equal(state1.toolMeta["discover_tools"]?.visibility, "plumbing");
      assert.equal(state1.toolMeta["read_tool_output"]?.visibility, "plumbing");
      assert.equal(state1.toolMeta["update_plan"]?.visibility, "plumbing");
      assert.equal(state1.toolMeta["demo_workflow"]?.visibility, "primary");

      sse.stop();
      await runtime1.shutdown();
      runtime1 = undefined;

      // 重启全新运行时，验证 taskPlan 自动重建与 message.phase 保留
      runtime2 = await startFromAppConfig(makeConfig(), {
        includeCli: false,
        silentLogger: true,
        rootDir: dir,
        persistPluginState: false
      });
      const web2 = runtime2.getService(WebServerServiceKey);
      const baseUrl2 = web2.getInfo().url.replace(/\/$/, "");
      const headers2 = { Authorization: `Bearer ${web2.getAuthToken()}` };
      const stateRes2 = await fetch(`${baseUrl2}/api/state`, { headers: headers2 });
      const state2 = (await stateRes2.json()) as {
        taskPlan: { goal?: string; steps: Array<{ title: string; status: string }> } | null;
      };
      assert.equal(state2.taskPlan?.goal, "验证叙事链路");
      assert.equal(state2.taskPlan?.steps.length, 2);

      const msgsRes2 = await fetch(`${baseUrl2}/api/sessions/narrative-e2e/messages`, { headers: headers2 });
      const msgsBody = (await msgsRes2.json()) as {
        messages: Array<{ role: string; phase?: string }>;
      };
      const assistants = msgsBody.messages.filter((m) => m.role === "assistant");
      assert.equal(assistants[0]?.phase, "commentary");
      assert.equal(assistants[1]?.phase, "final_answer");
    } finally {
      sse.stop();
      if (runtime1) await runtime1.shutdown();
      if (runtime2) await runtime2.shutdown();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
