import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ChatMessage } from "../../src/contracts/model.ts";
import { JsonlSessionStore, type SessionEvent } from "../../src/storage/jsonl-store.ts";
import { buildSessionTranscript } from "../../src/storage/session-transcript.ts";
import { formatAsMarkdown } from "../../src/storage/session-markdown.ts";

const start = 1789456132507;
const opts = { sessionId: "ses_demo", directory: "workspace" };
const timestamp = (seq: number) => start + seq * 10;
const eventsFor = (messages: ChatMessage[]): SessionEvent[] => messages.map((message, index) => ({
  formatVersion: 1,
  sessionId: opts.sessionId,
  seq: index + 1,
  timestamp: new Date(timestamp(index + 1)).toISOString(),
  type: "message",
  message
}));
const usage = (promptTokens: number, completionTokens: number) => ({
  promptTokens, completionTokens, totalTokens: promptTokens + completionTokens
});
const tokens = (input: number, output: number) => ({
  input, output, reasoning: 0, cache: { read: 0, write: 0 }
});

test("结构化会话导出、工具配对和旧记录回退", () => {
  const calls = ["completed", "error", "cancelled", "pending", "legacy"].map((id) => ({
    id,
    name: "review",
    rawArguments: id === "error" ? "{" : id === "legacy" ? "[]" : '{"action":"resume"}'
  }));
  const events = eventsFor([
    { role: "system", content: "hide this" },
    { role: "user", content: "继续\n检查" },
    { role: "tool", content: "stray result", toolCallId: "pending" },
    {
      role: "assistant", content: "检查中", reasoningContent: "已定位", modelId: "provider:model:variant",
      time: { start, end: start + 1 }, finishReason: "tool_calls", usage: usage(10, 2), toolCalls: calls
    },
    { role: "tool", content: "结果", toolCallId: "completed", toolStatus: "completed", time: { start: start + 2, end: start + 3 } },
    { role: "tool", content: "失败", toolCallId: "error", toolStatus: "error" },
    { role: "tool", content: "取消", toolCallId: "cancelled", toolStatus: "cancelled" },
    { role: "tool", content: "[恢复提示] 效果未知", toolCallId: "legacy" },
    { role: "tool", content: "不会覆盖首个结果", toolCallId: "completed" },
    { role: "assistant", content: "结束", usage: usage(3, 4), finishReason: "length" },
    { role: "assistant", content: "旧记录" }
  ]);
  const model = { id: "model:variant", providerID: "provider", variant: "default" };
  const unknown = { id: "unknown", providerID: "unknown", variant: "default" };
  const time = (created: number, completed = created) => ({ created, completed });
  const tool = (
    id: string, status: string, input: object, text: string | undefined, timing: object
  ) => ({
    type: "tool", id, name: "review",
    state: { status, input, content: text === undefined ? [] : [{ type: "text", text }], metadata: {} },
    time: timing
  });
  assert.deepEqual(buildSessionTranscript(events, opts), {
    info: {
      id: opts.sessionId, parentID: null,
      projectID: createHash("sha256").update(opts.directory).digest("hex"),
      agent: "build", model, cost: 0, tokens: tokens(13, 6),
      time: { created: timestamp(1), updated: timestamp(11) },
      title: "继续 检查", location: { directory: opts.directory }
    },
    messages: [
      { id: "msg_ses_demo_2", time: { created: timestamp(2) }, type: "user", text: "继续\n检查" },
      {
        id: "msg_ses_demo_4", time: time(start, start + 1), type: "assistant", agent: "build", model,
        content: [
          { type: "reasoning", text: "已定位", time: time(start, start + 1) },
          tool("completed", "completed", { action: "resume" }, "结果", time(start + 2, start + 3)),
          tool("error", "error", { raw: "{" }, "失败", time(timestamp(6))),
          tool("cancelled", "error", { action: "resume" }, "取消", time(timestamp(7))),
          tool("pending", "pending", { action: "resume" }, undefined, { created: start }),
          tool("legacy", "error", { raw: "[]" }, "[恢复提示] 效果未知", time(timestamp(8))),
          { type: "text", text: "检查中" }
        ],
        finish: "tool-calls", cost: 0, tokens: tokens(10, 2)
      },
      {
        id: "msg_ses_demo_10", time: time(timestamp(10)), type: "assistant", agent: "build", model: unknown,
        content: [{ type: "text", text: "结束" }], finish: "length", cost: 0, tokens: tokens(3, 4)
      },
      {
        id: "msg_ses_demo_11", time: time(timestamp(11)), type: "assistant", agent: "build", model: unknown,
        content: [{ type: "text", text: "旧记录" }], finish: "stop", cost: 0, tokens: tokens(0, 0)
      }
    ]
  });
  const empty = buildSessionTranscript([], { ...opts, parentID: "ses_parent", title: "空会话", agent: "plan" });
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(empty.info.time, { created: 0, updated: 0 });
  assert.equal(empty.info.parentID, "ses_parent");
  assert.equal(empty.info.title, "空会话");
  assert.equal(empty.info.agent, "plan");
  const terminated = buildSessionTranscript([
    ...eventsFor([{ role: "assistant", content: "部分回答", modelId: "provider:model", finishReason: "length" }]),
    {
      formatVersion: 1, sessionId: opts.sessionId, seq: 2,
      timestamp: new Date(timestamp(2)).toISOString(), type: "turn_end",
      modelId: "provider:model", status: "budget_exhausted", endReason: "步数上限",
      time: { start, end: start + 99 }, usage: usage(1, 2)
    }
  ], opts);
  assert.equal(terminated.messages[0]?.["turnStatus"], "budget_exhausted");
  assert.equal(terminated.messages[0]?.["turnEndReason"], "步数上限");
  assert.match(formatAsMarkdown(opts.sessionId, [], [{
    formatVersion: 1, sessionId: opts.sessionId, seq: 1,
    timestamp: new Date(timestamp(1)).toISOString(), type: "turn_end",
    modelId: "provider:model", status: "budget_exhausted", endReason: "步数上限",
    time: { start, end: start + 99 }, usage: usage(1, 2)
  }]), /turn_end.*budget_exhausted/);
});

test("CLI 从自定义日志目录导出最近会话并保留未完成调用，不改写源日志", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-transcript-"));
  try {
    const sessionDir = join(dir, "history");
    const older = new JsonlSessionStore(sessionDir, "older");
    const latest = new JsonlSessionStore(sessionDir, "latest");
    await older.appendMessage({ role: "user", content: "旧会话" });
    await latest.appendMessage({
      role: "assistant", content: "", toolCalls: [{ id: "call", name: "review", rawArguments: "{}" }]
    });
    await utimes(older.filePath, new Date(0), new Date(0));
    const complete = await readFile(latest.filePath, "utf-8");
    const withTail = complete + '{"incomplete"';
    await writeFile(latest.filePath, withTail);
    await writeFile(join(dir, "config.json"), JSON.stringify({
      plugins: [{ id: "storage-jsonl", config: { dir: "history" } }]
    }));
    const entry = fileURLToPath(new URL("../../bin/lincode.ts", import.meta.url));
    const run = (...args: string[]) => promisify(execFile)(process.execPath, [
      entry, "export", "--config", "config.json", ...args
    ], { cwd: dir });
    const { stdout } = await run();
    const data = JSON.parse(stdout);
    assert.equal(data.info.id, "latest");
    assert.equal(data.messages[0].content[0].state.status, "pending");
    assert.equal((await run("latest", "--format", "jsonl")).stdout, complete);
    await run("older", "--format", "md", "--out", "out.md");
    assert.match(await readFile(join(dir, "out.md"), "utf-8"), /旧会话/);
    await assert.rejects(run("latest", "--out", "history/latest.jsonl"), /EEXIST/);
    assert.equal(await readFile(latest.filePath, "utf-8"), withTail);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
