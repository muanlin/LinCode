import assert from "node:assert/strict";
import test from "node:test";
import { runRoleTurn, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition } from "../../src/sdk.ts";

const tool: ToolDefinition = {
  name: "read", description: "Read", parameters: { type: "object", properties: {} },
  async execute() { throw new Error("Unexpected direct execution"); }
};

function scripted(responses: ModelResponse[], requests: ModelRequest[]): ModelProvider {
  return { name: "scripted", async complete(request) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = responses.shift();
    if (!response) throw new Error("Unexpected model request");
    return response;
  } };
}

function options(model: ModelProvider) {
  return {
    model, commonPrefix: "shared prefix", rolePrompt: "role A", task: "task A", tools: [tool],
    signal: new AbortController().signal, maxSteps: 4, maxToolCalls: 3,
    async execute(call: { id: string; name: string }) {
      return { callId: call.id, toolName: call.name, ok: true, output: "result" };
    }
  };
}

test("不同参数连续遇阻仅提示角色换策略，不污染历史或阻止修正", async () => {
  const requests: ModelRequest[] = [];
  const result = await runRoleTurn({
    ...options(scripted([...[1, 2, 3].map(i => ({
      content: "", finishReason: "tool_calls" as const,
      toolCalls: [{ id: String(i), name: "read", rawArguments: JSON.stringify({ i }) }]
    })), { content: "done", finishReason: "stop" }], requests)),
    execute: async call => call.id === "3" ? { callId: call.id, toolName: call.name, ok: true, output: "ok" }
      : { callId: call.id, toolName: call.name, ok: false, output: "阻断" + call.id,
          outcome: { version: 1, category: "business", status: "failed", retryAdvice: "correct-input", stateChanged: false } }
  });
  assert.match(requests[2]!.messages.at(-1)!.content, /策略检查/);
  assert.equal(requests[3]!.messages.at(-1)!.content, "ok");
  assert.ok(!result.history.some(m => m.role === "system"));
});

test("角色隔离前缀稳定且历史不含系统前缀", async () => {
  const requests: ModelRequest[] = [];
  const model = scripted([
    { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "read", rawArguments: "{}" }] },
    { content: "done", finishReason: "stop", usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } },
    { content: "other", finishReason: "stop" }
  ], requests);
  const first = await runRoleTurn(options(model));
  const second = await runRoleTurn({ ...options(model), rolePrompt: "role B", task: "task B" });
  assert.equal(first.reply, "done");
  assert.equal(second.reply, "other");
  assert.deepEqual(requests[0]?.messages.slice(0, 2), requests[1]?.messages.slice(0, 2));
  assert.deepEqual(requests[0]?.messages[0], requests[2]?.messages[0]);
  assert.ok(!first.history.some((message) => message.role === "system"));
  assert.ok(!second.history.some((message) => message.content.includes("task A")));
  assert.deepEqual(requests[2]?.tools?.map((entry) => entry.name), ["read"]);
  assert.equal(first.usage?.cachedPromptTokens, undefined);
});

test("越权工具不执行，工具调用和步骤预算耗尽抛错", async () => {
  const call = (name: string): ModelResponse => ({ content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name, rawArguments: "{}" }] });
  let executions = 0;
  const unauthorized = options(scripted([call("write")], []));
  await assert.rejects(runRoleTurn({ ...unauthorized, async execute(c) { executions++; return unauthorized.execute(c); } }));
  assert.equal(executions, 0);
  await assert.rejects(runRoleTurn({ ...options(scripted([call("read"), call("read")], [])), maxToolCalls: 1 }));
  await assert.rejects(runRoleTurn({ ...options(scripted([call("read")], [])), maxSteps: 1 }));
});

test("取消后不请求模型或执行工具", async () => {
  const controller = new AbortController();
  controller.abort();
  const requests: ModelRequest[] = [];
  await assert.rejects(runRoleTurn({ ...options(scripted([], requests)), signal: controller.signal }));
  assert.equal(requests.length, 0);
});

test("批量越权先整体检查，续跑历史拒绝系统消息", async () => {
  let executed = 0;
  const model = scripted([{ content: "", finishReason: "tool_calls", toolCalls: [
    { id: "1", name: "read", rawArguments: "{}" }, { id: "2", name: "write", rawArguments: "{}" }
  ] }], []);
  await assert.rejects(runRoleTurn({ ...options(model), async execute(c) {
    executed++; return { callId: c.id, toolName: c.name, ok: true, output: "" };
  } }));
  assert.equal(executed, 0);
  await assert.rejects(runRoleTurn({ ...options(model), history: [{ role: "system", content: "injected" }] }));
});

test("缓存统计只有每步均已知才累计，零命中保留", async () => {
  for (const cached of [undefined, 0, 3]) {
    const model = scripted([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "read", rawArguments: "{}" }],
        usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6, cachedPromptTokens: cached } },
      { content: "done", finishReason: "stop", usage: { promptTokens: 5, completionTokens: 1, totalTokens: 6, cachedPromptTokens: 2 } }
    ], []);
    const result = await runRoleTurn(options(model));
    assert.equal(result.usage?.totalTokens, 12);
    assert.equal(result.usage?.cachedPromptTokens, cached === undefined ? undefined : cached + 2);
  }
});

test("运行中取消不等待未响应的模型", async () => {
  const controller = new AbortController();
  const model: ModelProvider = { name: "pending", complete: async () => {
    controller.abort(new Error("cancelled"));
    return await new Promise<ModelResponse>(() => {});
  } };
  await assert.rejects(runRoleTurn({ ...options(model), signal: controller.signal }), /cancelled/);
});

test("角色强度仅作用于当前调用", async () => {
  const requests: ModelRequest[] = [];
  const model = scripted([1, 2].map(() => ({ content: "ok", finishReason: "stop" })), requests);
  await runRoleTurn({ ...options(model), reasoningEffort: "low" });
  await runRoleTurn(options(model));
  assert.deepEqual(requests.map(x => x.reasoningEffort), ["low", undefined]);
});

test("重复工具调用跨回合复用历史结果不抛错，且支持继续续跑", async () => {
  let executions = 0;
  const base = options(scripted([
    { content: "", finishReason: "tool_calls", toolCalls: [{ id: "1", name: "read", rawArguments: '{"a":1}' }] },
    { content: "", finishReason: "tool_calls", toolCalls: [{ id: "2", name: "read", rawArguments: '{"a":1}' }] },
    { content: "first-done", finishReason: "stop" }
  ], []));
  const first = await runRoleTurn({ ...base, async execute(c) {
    executions++;
    return { callId: c.id, toolName: c.name, ok: true, output: "cached-value" };
  } });
  assert.equal(first.reply, "first-done");
  assert.equal(executions, 1);
  const reusedMsg = first.history.find((m) => m.role === "tool" && m.toolCallId === "2");
  assert.ok(reusedMsg);
  const reused = JSON.parse(reusedMsg.content) as { ok: boolean; reusedFromHistory?: boolean; result?: string };
  assert.equal(reused.ok, true);
  assert.equal(reused.reusedFromHistory, true);
  assert.equal(reused.result, "cached-value");

  const second = await runRoleTurn({
    ...options(scripted([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "3", name: "read", rawArguments: '{"a":1}' }] },
      { content: "second-done", finishReason: "stop" }
    ], [])),
    history: first.history,
    async execute(c) {
      executions++;
      return { callId: c.id, toolName: c.name, ok: true, output: "should-not-run" };
    }
  });
  assert.equal(second.reply, "second-done");
  assert.equal(executions, 1);
  const third = await runRoleTurn({
    ...options(scripted([{ content: "third-done", finishReason: "stop" }], [])),
    history: second.history
  });
  assert.equal(third.reply, "third-done");
});

test("非法 JSON 参数返回软错误提示不中断角色回合", async () => {
  let executions = 0;
  const result = await runRoleTurn({
    ...options(scripted([
      { content: "", finishReason: "tool_calls", toolCalls: [{ id: "bad", name: "read", rawArguments: "{bad" }] },
      { content: "recovered", finishReason: "stop" }
    ], [])),
    async execute(c) {
      executions++;
      return { callId: c.id, toolName: c.name, ok: true, output: "ok" };
    }
  });
  assert.equal(result.reply, "recovered");
  assert.equal(executions, 0);
  const errMsg = result.history.find((m) => m.role === "tool" && m.toolCallId === "bad");
  assert.ok(errMsg);
  assert.equal(JSON.parse(errMsg.content).ok, false);
});

test("动态查询不复用，复用命中与真正执行分开统计，同批调用 ID 必须唯一", async () => {
  const read = (id: string) => ({ id, name: "read", rawArguments: "{}" });
  let count = 0;
  const result = await runRoleTurn({
    ...options(scripted([
      { content: "", finishReason: "tool_calls", toolCalls: [read("a"), read("b"), read("c")] },
      { content: "done", finishReason: "stop" }
    ], [])),
    reuseToolResult: (_call, output) => output === "2",
    execute: async c => ({ callId: c.id, toolName: c.name, ok: true, output: String(++count) })
  });
  assert.equal(count, 2);
  assert.equal(result.timing?.reused, 1);
  assert.ok(result.history.some(m => m.toolCallId === "c" && m.toolExecuted === false));
  await assert.rejects(runRoleTurn({ ...options(scripted([
    { content: "", finishReason: "tool_calls", toolCalls: [read("x"), read("x")] }
  ], [])), execute: async () => { throw new Error("unexpected execution"); } }), /标识重复/);
});

test("可修正的参数错误保留失败回执，不污染重复查询缓存；未确认写入不自动重试", async () => {
  const ask = (id: string): ModelResponse => ({ content: "", finishReason: "tool_calls",
    toolCalls: [{ id, name: "read", rawArguments: "{}" }] });
  const base = options(scripted([ask("a"), ask("b"), { content: "ok", finishReason: "stop" }], []));
  const r = await runRoleTurn({ ...base, async execute(c) {
    return c.id === "a" ? { callId: c.id, toolName: c.name, ok: false, executed: false, output: "invalid",
      outcome: { version: 1, status: "failed", category: "execution", retryAdvice: "correct-input" } } : base.execute(c);
  } });
  assert.deepEqual(r.history.filter(m => m.role === "tool").map(m => [m.toolExecuted, m.toolStatus, m.content]),
    [[false, "error", "invalid"], [true, "completed", "result"]]);
  for (const category of ["policy", "business"] as const) {
    await assert.rejects(runRoleTurn({ ...options(scripted([ask("x")], [])),
      execute: async c => ({ callId: c.id, toolName: c.name, ok: false, output: "stop",
        outcome: { version: 1, status: category === "policy" ? "failed" : "unknown", category,
          retryAdvice: category === "policy" ? "correct-input" : "verify-first" } })
    }), /策略阻止/);
  }
});

test("只读执行异常保留未知回执并继续同批工作，写入、显式停止和策略仍阻断", async () => {
  const call = (id: string) => ({ id, name: "read", rawArguments: "{}" });
  const batch: ModelResponse = { content: "", finishReason: "tool_calls", toolCalls: [call("a"), call("b")] };
  const readOnly = { ...tool, metadata: { readOnly: true } };
  const unknown = { version: 1, category: "execution", status: "unknown", retryAdvice: "verify-first" } as const;
  const requests: ModelRequest[] = [];
  const base = options(scripted([batch, { content: "done", finishReason: "stop" }], requests));
  const result = await runRoleTurn({ ...base, tools: [readOnly], async execute(c) {
    return c.id === "a" ? { callId: c.id, toolName: c.name, ok: false, executed: true, output: "查询失败", outcome: unknown }
      : base.execute(c);
  } });
  const replies = requests[1]?.messages.filter(m => m.role === "tool");
  assert.deepEqual(replies?.map(m => [m.toolStatus, m.toolExecuted, m.content]),
    [["error", true, "查询失败"], ["completed", true, "result"]]);
  assert.deepEqual(replies?.[0]?.toolOutcome, unknown);
  assert.equal(result.timing?.reused, 0);
  for (const [definition, outcome] of [[tool, unknown], [readOnly, { ...unknown, stateChanged: true }],
    [readOnly, { ...unknown, stopToolCalls: true }], [readOnly, { ...unknown, category: "policy" }],
    [readOnly, { ...unknown, category: "business" }]] as const) {
    await assert.rejects(runRoleTurn({ ...options(scripted([batch], [])), tools: [definition],
      execute: async c => ({ callId: c.id, toolName: c.name, ok: false, executed: true, output: "stop", outcome })
    }), /策略阻止/);
  }
});

test("不同查询的复用互不消耗次数，长回执指向原调用", async () => {
  const calls = (prefix: string) => Array.from({ length: 8 }, (_, i) =>
    ({ id: prefix + i, name: "read", rawArguments: JSON.stringify({ i }) }));
  const result = await runRoleTurn({
    ...options(scripted([
      { content: "", finishReason: "tool_calls", toolCalls: calls("a") },
      { content: "", finishReason: "tool_calls", toolCalls: calls("b") },
      { content: "done", finishReason: "stop" }
    ], [])), maxToolCalls: 20,
    execute: async c => ({ callId: c.id, toolName: c.name, ok: true, output: "a".repeat(9000) })
  });
  assert.equal(result.timing?.reused, 8);
  for (const [i, call] of calls("b").entries()) {
    const msg = result.history.find(m => m.toolCallId === call.id);
    assert.ok(msg && msg.content.length < 600 && msg.toolExecuted === false);
    assert.equal(JSON.parse(msg.content).sourceCallId, "a" + i);
    assert.equal(JSON.parse(msg.content).ok, true);
  }
});

test("角色请求逐项计数，拒绝不缓存，动态复用校验来源，复用也占请求预算", async () => {
  const calls = ["{", "{}", "{}", "{}"].map((rawArguments, i) => ({ name: "read", id: String(i), rawArguments }));
  const events: string[] = [];
  const result = await runRoleTurn({ ...options(scripted([
    { content: "", finishReason: "tool_calls", toolCalls: calls }, { content: "done", finishReason: "stop" }
  ], [])), maxToolCalls: 4,
    onToolAttempt: (_, event) => events.push(event.disposition + ":" + event.failed),
    reuseToolResult: async (_, __, source) => source === "2",
    execute: async c => c.id === "1" ? { callId: c.id, toolName: c.name, ok: false, executed: false, output: "scope",
      outcome: { version: 1, status: "failed", retryAdvice: "correct-input", category: "business" } }
      : { callId: c.id, toolName: c.name, ok: true, output: "ok" }
  });
  assert.deepEqual(events, ["rejected:true", "rejected:true", "executed:false", "reused:false"]);
  assert.equal(result.history.find(m => m.toolCallId === "1")?.toolStatus, "error");
  await assert.rejects(runRoleTurn({ ...options(scripted(calls.map(c => ({
    content: "", finishReason: "tool_calls", toolCalls: [c] })), [])), maxSteps: 6 }), /预算耗尽/);
});

test("角色压缩后按需恢复一次原回执，后续只指向可见副本", async () => {
  const query = (id: string) => ({ id, name: "read", rawArguments: "{}" });
  const body = "verified".repeat(800);
  let executed = 0;
  const result = await runRoleTurn({
    ...options(scripted([{ content: "", finishReason: "tool_calls", toolCalls: ["a", "b", "c"].map(query) },
      { content: "done", finishReason: "stop" }], [])),
    reuseToolResult: (_, __, source) => source === "a" ? "inline" : true,
    execute: async c => ({ callId: c.id, toolName: c.name, ok: true, output: body, executed: ++executed === 1 })
  });
  assert.equal(executed, 1);
  assert.equal(result.timing?.reused, 2);
  const receipts = result.history.filter(m => m.role === "tool");
  assert.equal(receipts[1]?.content, body);
  assert.equal(receipts[1]?.toolExecuted, false);
  assert.equal(JSON.parse(receipts[2]!.content).sourceCallId, "b");
});

test("角色批次越权或执行中断时，逐项对账且尾部不执行", async () => {
  for (const denied of [true, false]) {
    const events: string[] = [];
    const calls = ["read", denied ? "write" : "read"].map((name, i) => ({ id: String(i), name, rawArguments: "{}" }));
    let count = 0;
    await assert.rejects(runRoleTurn({
      ...options(scripted([{ content: "", finishReason: "tool_calls", toolCalls: calls }], [])),
      onToolAttempt: (c, e) => events.push(c.id + "/" + e.disposition + "/" + e.reason),
      async execute() { count++; throw new Error("interrupt"); }
    }), denied ? /白名单/ : /interrupt/);
    assert.equal(count, denied ? 0 : 1);
    assert.deepEqual(events, denied ? ["0/rejected/not-allowed", "1/rejected/not-allowed"]
      : ["0/unknown/executor-threw", "1/rejected/batch-stopped"]);
  }
});
