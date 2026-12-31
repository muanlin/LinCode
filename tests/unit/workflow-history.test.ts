import test from "node:test";
import assert from "node:assert/strict";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { ContextBuilderKey } from "../../src/contracts/services.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";

test("历史派工保留版本、未决项计数与失败原因，原回执及当前组保持完整", async () => {
  const runtime = await startFromAppConfig({ plugins: [{ id: "context-basic", config: {
    historicalToolChars: 400, recentToolGroups: 1, maxToolOutputChars: 3000
  } }] }, { includeCli: false, silentLogger: true });
  try {
    const content = JSON.stringify({ runId: "r", revision: 5, stage: "work", report: "x".repeat(900),
      openIssues: ["hold"], outcome: { summary: "missing evidence" }, actions: ["revise"] });
    const messages: ChatMessage[] = [];
    for (const id of ["a", "b"]) messages.push(
      { role: "assistant", content: "", toolCalls: [{ id, name: "workflow", rawArguments: "{}" }] },
      { role: "tool", content, toolCallId: id, toolStatus: id === "a" ? "error" : "completed" });
    const results = runtime.getService(ContextBuilderKey).buildMessages(messages).filter(m => m.role === "tool");
    assert.match(results[0]!.content, /error/);
    assert.match(results[0]!.content, /"revision":5.*"openIssuesCount":1.*missing evidence.*revise/);
    assert.equal(results[1]!.content, content);
    assert.equal(messages[1]!.content, content);
  } finally { await runtime.shutdown(); }
});
