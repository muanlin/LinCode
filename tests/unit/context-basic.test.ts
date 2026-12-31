/**
 * LinCode - P6-4 单元测试：上下文预算裁剪、工具输出截断与调用/结果组原子保留
 */

import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ContextBuilderKey, ToolRegistryKey } from "../../src/contracts/services.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";

test("P6-4 上下文裁剪与工具输出截断测试", async (t) => {
  await t.test("仅折叠本轮可见的同文件重叠行，保留修改、其他文件及裁剪后的重读", async () => {
    const runtime = await startFromAppConfig({ plugins: [{ id: "context-basic", config: { maxMessages: 6 } }] },
      { includeCli: false, silentLogger: true });
    try {
      const builder = runtime.getService(ContextBuilderKey);
      const read = (id: string, path: string, content: string): ChatMessage[] => [
        { role: "assistant", content: "", toolCalls: [{ id, name: "read_file", rawArguments: JSON.stringify({ path }) }] },
        { role: "tool", toolName: "read_file", toolCallId: id, content }
      ];
      const shared = "2\t" + "x".repeat(150);
      const first = read("a", "model.ts", "1\told\n" + shared + "\n3\told");
      const next = read("b", "model.ts", shared + "\n3\tupdated");
      const other = read("c", "other.ts", shared);
      const view = builder.buildMessages([...first, ...next, ...other]);
      assert.match(view[3]!.content, /第 2-2 行.*\n3\tupdated/);
      assert.equal(view[5]!.content, shared);
      assert.equal(next[1]!.content, shared + "\n3\tupdated");
      assert.equal(builder.buildMessages([...first, ...other, ...other, ...next]).at(-1)?.content, next[1]!.content);
    } finally { await runtime.shutdown(); }
  });
  await t.test("截断超长工具输出时不修改原始历史，且不切断工具调用/结果对", async () => {
    const runtime = await startFromAppConfig(
      {
        plugins: [
          {
            id: "context-basic",
            config: { maxMessages: 4, maxToolOutputChars: 10 }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );

    const builder = runtime.getService(ContextBuilderKey);

    const rawHistory: ChatMessage[] = [
      { role: "system", content: "系统约束" },
      { role: "user", content: "第一轮旧提问" },
      { role: "assistant", content: "第一轮旧回答" },
      { role: "user", content: "第二轮提问" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-1", name: "calculator", rawArguments: "{}" }]
      },
      { role: "tool", toolCallId: "tc-1", content: "0123456789_EXTRA_LONG" },
      { role: "assistant", content: "最终回答" }
    ];

    const view = builder.buildMessages(rawHistory);

    // 1. 系统消息始终保留
    assert.equal(view[0]?.role, "system");
    assert.equal(view[0]?.content, "系统约束");

    // 2. 因为 maxMessages=4，system(1) + 预算3，最后两组为 [assistant(tc-1), tool(tc-1)] + [assistant(最终回答)] = 3 条，
    //    不会在 assistant(tc-1) 和 tool(tc-1) 之间切断！
    assert.equal(view.length, 4);
    assert.equal(view[1]?.role, "assistant");
    assert.equal(view[1]?.toolCalls?.[0]?.id, "tc-1");
    assert.equal(view[2]?.role, "tool");
    assert.match(view[2]?.content ?? "", /已截断/);
    assert.equal(view[3]?.content, "最终回答");

    // 3. 原始历史中的 tool 内容未被破坏
    assert.equal(rawHistory[5]?.content, "0123456789_EXTRA_LONG");

    await runtime.shutdown();
  });

  await t.test("maxTotalChars 预算生效且至少保留最新一组对话", async () => {
    const rt = await startFromAppConfig(
      {
        plugins: [
          {
            id: "context-basic",
            config: { maxMessages: 20, maxToolOutputChars: 1000, maxTotalChars: 50 }
          }
        ]
      },
      { includeCli: false, silentLogger: true }
    );
    const builder = rt.getService(ContextBuilderKey);
    const view = builder.buildMessages([
      { role: "system", content: "sys" },
      { role: "user", content: "旧问题".padEnd(30, "a") },
      { role: "assistant", content: "旧回答".padEnd(30, "b") },
      { role: "user", content: "最新问题".padEnd(30, "c") }
    ]);

    assert.equal(view.length, 2);
    assert.equal(view[0]?.role, "system");
    assert.match(view[1]?.content ?? "", /^最新问题/);

    await rt.shutdown();
  });
});

test("可选历史工具压缩保留最近三组、参数、失败线索和当前用户要求", async () => {
  const runtime = await startFromAppConfig(
    { plugins: [{ id: "context-basic", config: {
      historicalToolChars: 10, recentToolGroups: 3, maxToolOutputChars: 1000,
      maxMessages: 30, maxTotalChars: 10000
    } }] },
    { includeCli: false, silentLogger: true }
  );
  try {
    const history: ChatMessage[] = [
      { role: "system", content: "系统" },
      { role: "user", content: "当前要求" }
    ];
    for (let i = 0; i < 4; i++) {
      history.push(
        { role: "assistant", content: "", reasoningContent: "思考", toolCalls: [
          { id: String(i), name: "read", rawArguments: JSON.stringify({ index: i }) }
        ] },
        { role: "tool", toolCallId: String(i), content: "HEAD_0123456789_TAIL", toolStatus: i === 0 ? "error" : "completed" }
      );
    }
    const original = JSON.stringify(history);
    const view = runtime.getService(ContextBuilderKey).buildMessages(history);
    assert.equal(view[1]?.content, "当前要求");
    assert.equal(view[2]?.toolCalls?.[0]?.rawArguments, '{"index":0}');
    assert.equal(view[2]?.reasoningContent, "思考");
    assert.match(view[3]?.content ?? "", /已省略/);
    assert.match(view[3]?.content ?? "", /error/);
    assert.match(view[3]?.content ?? "", /TAIL$/);
    assert.equal(view[5]?.content, "HEAD_0123456789_TAIL");
    assert.equal(JSON.stringify(history), original);
  } finally {
    await runtime.shutdown();
  }
});

test("启用压缩时预算不足仍保留最近用户要求，推理计入预算", async () => {
  const runtime = await startFromAppConfig(
    { plugins: [{ id: "context-basic", config: {
      historicalToolChars: 10, maxMessages: 2, maxTotalChars: 20
    } }] },
    { includeCli: false, silentLogger: true }
  );
  try {
    const view = runtime.getService(ContextBuilderKey).buildMessages([
      { role: "system", content: "系统" },
      { role: "user", content: "当前要求" },
      { role: "assistant", content: "旧回答" },
      { role: "assistant", content: "回答", reasoningContent: "思".repeat(30) }
    ]);
    assert.deepEqual(view.map((m) => m.content), ["系统", "当前要求", "回答"]);
  } finally {
    await runtime.shutdown();
  }
});

test("historicalToolArgChars 与 historicalReasoningChars 仅压缩历史工具组且保持合法 JSON", async () => {
  const runtime = await startFromAppConfig(
    {
      plugins: [
        {
          id: "context-basic",
          config: {
            historicalToolChars: 120,
            historicalToolArgChars: 200,
            historicalReasoningChars: 40,
            recentToolGroups: 2,
            maxToolOutputChars: 4000,
            maxMessages: 40,
            maxTotalChars: 50000
          }
        }
      ]
    },
    { includeCli: false, silentLogger: true }
  );
  try {
    const bigDesign = { components: Array.from({ length: 20 }, (_, i) => ({ ref: `R${i}`, value: "10k" })) };
    const history: ChatMessage[] = [
      { role: "system", content: "系统" },
      { role: "user", content: "设计 555 呼吸灯" }
    ];
    for (let i = 0; i < 4; i++) {
      history.push(
        {
          role: "assistant",
          content: "",
          reasoningContent: `第${i}轮推理开始_${"长思考内容".repeat(20)}_结尾${i}`,
          toolCalls: [
            {
              id: `tc-${i}`,
              name: "eda_verify_all",
              rawArguments: JSON.stringify({ projectDir: `output/p${i}`, designSpec: bigDesign })
            }
          ]
        },
        { role: "tool", toolCallId: `tc-${i}`, content: `结果_${i}_${"x".repeat(300)}` }
      );
    }
    const original = JSON.stringify(history);
    const view = runtime.getService(ContextBuilderKey).buildMessages(history);

    // 历史第 0 组：参数被压缩为合法 JSON 且保留 projectDir，推理被精简且非空
    const oldAsst = view[2];
    assert.equal(oldAsst?.role, "assistant");
    assert.match(oldAsst.content, /仅保留部分参数/);
  const oldArgs = oldAsst?.toolCalls?.[0]?.rawArguments ?? "";
    const parsedOldArgs = JSON.parse(oldArgs) as Record<string, unknown>;
    assert.equal(parsedOldArgs["projectDir"], "output/p0");
    assert.equal("designSpec" in parsedOldArgs, false);
    assert.equal("_omittedKeys" in parsedOldArgs, false);
    assert.equal("_omittedArgs" in parsedOldArgs, false);
    assert.equal("_originalChars" in parsedOldArgs, false);
    assert.match(oldAsst?.reasoningContent ?? "", /历史推理已精简/);
    assert.match(oldAsst?.reasoningContent ?? "", /结尾0$/);

    // 近期第 3 组：参数和推理均保持原样
    const recentAsst = view[view.length - 2];
    assert.equal(recentAsst?.role, "assistant");
    assert.equal(recentAsst?.toolCalls?.[0]?.rawArguments, history[history.length - 2]?.toolCalls?.[0]?.rawArguments);
    assert.equal(recentAsst?.reasoningContent, history[history.length - 2]?.reasoningContent);

    // 原始历史不被修改
    assert.equal(JSON.stringify(history), original);
  } finally {
    await runtime.shutdown();
  }
});

test("historicalBatchSize 分桶冻结前缀以保持 KV Prefix Cache 稳定", async () => {
  const runtime = await startFromAppConfig(
    {
      plugins: [
        {
          id: "context-basic",
          config: {
            historicalToolChars: 20,
            recentToolGroups: 2,
            historicalBatchSize: 4,
            maxToolOutputChars: 4000,
            maxMessages: 40,
            maxTotalChars: 50000
          }
        }
      ]
    },
    { includeCli: false, silentLogger: true }
  );
  try {
    const builder = runtime.getService(ContextBuilderKey);
    const makeHistory = (groups: number): ChatMessage[] => {
      const h: ChatMessage[] = [
        { role: "system", content: "系统" },
        { role: "user", content: "需求" }
      ];
      for (let i = 0; i < groups; i++) {
        h.push(
          { role: "assistant", content: "", toolCalls: [{ id: `t${i}`, name: "fn", rawArguments: "{}" }] },
          { role: "tool", toolCallId: `t${i}`, content: `OUTPUT_${i}_${"Z".repeat(80)}` }
        );
      }
      return h;
    };

    // 5 组时 rawHistoricalCount = 3 < 4 => cutoff = 0，全部不压缩
    const v5 = builder.buildMessages(makeHistory(5));
    assert.ok(!v5.some((m) => m.role === "tool" && m.content.includes("已省略")));

    // 6 组时 rawHistoricalCount = 4 => cutoff = 4，前 4 组一起压缩
    const v6 = builder.buildMessages(makeHistory(6));
    const compressed6 = v6.filter((m) => m.role === "tool" && m.content.includes("已省略"));
    assert.equal(compressed6.length, 4);

    // 7 组时 rawHistoricalCount = 5 => cutoff 仍为 4，前 6 组前缀与 v6 完全一致
    const v7 = builder.buildMessages(makeHistory(7));
    assert.deepEqual(v7.slice(0, v6.length), v6);
  } finally {
    await runtime.shutdown();
  }
});

test("repairToolCall 自动剥离未声明的 _omittedArgs / _originalChars 压缩元字段", async () => {
  const { repairToolCall } = await import("../../src/tools/arg-repair.ts");
  assert.throws(() => repairToolCall("demo", { _omittedArgs: ["runId"] }, () => true, () => ({})), /已省略 runId/);
  const repaired = repairToolCall(
    "eda_design_workflow",
    { action: "verify_and_review", runId: "current", _omittedArgs: ["runId"], _originalChars: 330, _omitted: true, _omittedKeys: [] },
    (name) => name === "eda_design_workflow",
    () => ({ type: "object", properties: { action: { type: "string" }, runId: { type: "string" } }, additionalProperties: false })
  );
  assert.ok(repaired);
  assert.equal(repaired.args["action"], "verify_and_review");
  assert.equal("_omittedArgs" in repaired.args, false);
  assert.equal("_originalChars" in repaired.args, false);
  assert.equal("_omitted" in repaired.args, false);
  assert.equal("_omittedKeys" in repaired.args, false);
});

test("历史参数压缩保留短调用中的完整必填数组", async () => {
  const runtime = await startFromAppConfig({ plugins: [
    { id: "mode-manager" }, { id: "policy-mode" }, { id: "tools" },
    { id: "context-basic", config: { historicalToolArgChars: 100, recentToolGroups: 1 } }
  ] }, { includeCli: false, silentLogger: true });
  try {
    runtime.getService(ToolRegistryKey).register({ name: "demo", description: "demo",
      parameters: { type: "object", required: ["items"], properties: { items: { type: "array" } } },
      async execute() { return ""; } });
    const rawArguments = JSON.stringify({ items: ["x".repeat(200)], goal: "a" });
    const messages = ["first", "second"].flatMap((id): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id, name: "demo", rawArguments }] },
      { role: "tool", toolCallId: id, content: "ok" }
    ]);
    const view = runtime.getService(ContextBuilderKey).buildMessages(messages);
    assert.equal(view[0]?.toolCalls?.[0]?.rawArguments, rawArguments);
  } finally { await runtime.shutdown(); }
});

test("历史同参成功回执只折叠逐字相同的副本，最近失败保留恢复语义", async () => {
  const runtime = await startFromAppConfig({ plugins: [{ id: "context-basic", config: {
    historicalToolChars: 600, recentToolGroups: 1, maxToolOutputChars: 700,
    maxMessages: 30, maxTotalChars: 10000
  } }] }, { includeCli: false, silentLogger: true });
  try {
    const history: ChatMessage[] = [{ role: "user", content: "test" }];
    for (const id of ["a", "b", "c"]) history.push(
      { role: "assistant", content: "", toolCalls: [{ id, name: "lookup", rawArguments: "{}" }] },
      { role: "tool", content: "x".repeat(520) + (id === "b" ? "2" : "1"), toolCallId: id, toolStatus: "completed",
        toolOutcome: { version: 1, category: "execution", status: "succeeded", stateChanged: false, retryAdvice: "do-not-replay" } });
    const builder = runtime.getService(ContextBuilderKey);
    const results = builder.buildMessages(history).filter(m => m.role === "tool");
    assert.match(results[0]!.content, /逐字相同/);
    assert.equal(results[1]!.content, history[4]!.content);
    assert.equal(results[2]!.content, history[6]!.content);
    history[6] = { ...history[6]!, content: "a".repeat(900), toolStatus: "error",
      toolOutcome: { version: 1, category: "business", status: "unknown", retryAdvice: "verify-first", stateChanged: true } };
    const failed = builder.buildMessages(history).filter(m => m.role === "tool");
    assert.equal(failed[0]!.content, history[2]!.content);
    assert.match(failed[2]!.content, /business unknown verify-first stateChanged=true/);
  } finally { await runtime.shutdown(); }
});

test("历史试算保留整批参数和回执尾部的版本，近期组与原始消息不变", async () => {
  const runtime = await startFromAppConfig({ plugins: [
    { id: "mode-manager" }, { id: "policy-mode" }, { id: "tools" },
    { id: "context-basic", config: { historicalToolArgChars: 120, historicalToolChars: 180, recentToolGroups: 1 } }
  ] }, { includeCli: false, silentLogger: true });
  try {
    runtime.getService(ToolRegistryKey).register({ name: "preview", description: "preview",
      parameters: { type: "object", properties: { dryRun: { type: "boolean" }, items: { type: "array" } } },
      async execute() { return ""; } });
    const rawArguments = JSON.stringify({ dryRun: true, items: ["x".repeat(230)] });
    const content = JSON.stringify({ ok: true, details: "x".repeat(500), baseVersion: "v012", nextOffset: 16 });
    const messages = ["first", "second"].flatMap((id): ChatMessage[] => [
      { role: "assistant", content: "", toolCalls: [{ id, name: "preview", rawArguments }] },
      { role: "tool", toolCallId: id, content, toolStatus: "completed" }
    ]);
    const view = runtime.getService(ContextBuilderKey).buildMessages(messages);
    assert.equal(view[0]?.toolCalls?.[0]?.rawArguments, rawArguments);
    assert.match(view[1]!.content, /"baseVersion":"v012","nextOffset":16/);
    assert.equal(view[3]?.content, content);
    assert.equal(messages[1]?.content, content);
  } finally { await runtime.shutdown(); }
});

test("同参只读回执忽略参数键顺序，数组次序仍有意义", async () => {
  const runtime = await startFromAppConfig({ plugins: [{ id: "context-basic", config: {
    historicalToolChars: 640, recentToolGroups: 1, maxToolOutputChars: 700
  } }] }, { includeCli: false, silentLogger: true });
  try {
    const messages: ChatMessage[] = [{ role: "user", content: "test" }];
    for (const [i, args] of [{ key: [1, 2], n: 1 }, { n: 1, key: [2, 1] }, { n: 1, key: [1, 2] }].entries()) {
      messages.push({ role: "assistant", content: "", toolCalls: [{ id: String(i), name: "query", rawArguments: JSON.stringify(args) }] },
        { role: "tool", content: "q".repeat(620), toolCallId: String(i), toolStatus: "completed",
          toolOutcome: { version: 1, category: "execution", status: "succeeded", stateChanged: false, retryAdvice: "do-not-replay" } });
    }
    const results = runtime.getService(ContextBuilderKey).buildMessages(messages).filter(m => m.role === "tool");
    assert.deepEqual(results.map(m => m.content.length === 620), [false, true, true]);
    assert.equal(messages[2]?.content.length, 620);
  } finally { await runtime.shutdown(); }
});
