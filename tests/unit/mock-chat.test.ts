/**
 * LinCode - P2-1 单元测试：ModelProvider 契约与多轮 Mock 聊天
 */

import test from "node:test";
import assert from "node:assert/strict";
import type { ChatMessage } from "../../src/contracts/model.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { runChatTurn } from "../../src/cli/chat.ts";

test("P2-1 Mock 模型与多轮会话测试", async (t) => {
  await t.test("连续两轮对话应保留上下文历史", async () => {
    const provider = new MockModelProvider(["第一轮回复", "第二轮回复"]);
    const history: ChatMessage[] = [{ role: "system", content: "系统提示" }];

    const r1 = await runChatTurn(provider, history, "你好");
    assert.equal(r1.content, "第一轮回复");
    assert.equal(history.length, 3);

    const r2 = await runChatTurn(provider, history, "继续");
    assert.equal(r2.content, "第二轮回复");
    assert.equal(history.length, 5);

    // 验证第二轮发给模型的消息确实包含了第一轮对话
    const secondReqMessages = provider.recordedRequests[1]?.messages;
    assert.equal(secondReqMessages?.length, 4);
    assert.equal(secondReqMessages?.[1]?.content, "你好");
    assert.equal(secondReqMessages?.[2]?.content, "第一轮回复");
    assert.equal(secondReqMessages?.[3]?.content, "继续");
  });

  await t.test("空输入应拒绝且不污染历史", async () => {
    const provider = new MockModelProvider(["不会用到"]);
    const history: ChatMessage[] = [];

    await assert.rejects(() => runChatTurn(provider, history, "   "), /不能为空/);
    assert.equal(history.length, 0);
    assert.equal(provider.recordedRequests.length, 0);
  });

  await t.test("取消信号与预设耗尽时应回滚未完成的用户消息", async () => {
    const provider = new MockModelProvider(["仅一条"]);
    const history: ChatMessage[] = [];

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => runChatTurn(provider, history, "被取消", controller.signal), /取消/);
    assert.equal(history.length, 0);

    await runChatTurn(provider, history, "第一条");
    await assert.rejects(() => runChatTurn(provider, history, "第二条"), /已耗尽/);
    // 失败的第二条应被回滚，history 仍只有第一轮的 2 条消息
    assert.equal(history.length, 2);
  });
});
