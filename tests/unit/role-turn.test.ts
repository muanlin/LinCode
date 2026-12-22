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
