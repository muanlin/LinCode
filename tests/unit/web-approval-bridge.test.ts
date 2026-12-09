import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import {
  WebApprovalBridge,
  type ApprovalResolvedEvent,
  type PendingApprovalView
} from "../../src/web/approval-bridge.ts";
import type { ApprovalUiEvent } from "../../src/contracts/services.ts";
import { ApprovalPortKey } from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { createTuiApprovalPlugin } from "../../src/plugins/approval-tui.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

function makeEvent(signal?: AbortSignal): {
  ev: ApprovalUiEvent;
  responses: boolean[];
} {
  const responses: boolean[] = [];
  return {
    ev: {
      request: {
        toolName: "write_file",
        targetScope: "demo.txt",
        summary: "写入 demo.txt",
        argsHash: "hash-1",
        diffLines: ["+ hello"],
        kind: "standard",
        requireExplicitConfirm: false
      },
      signal,
      respond: (approved: boolean) => {
        responses.push(approved);
      }
    },
    responses
  };
}

function makeBridge(timeoutMs = 60_000): {
  bridge: WebApprovalBridge;
  pending: PendingApprovalView[];
  resolved: ApprovalResolvedEvent[];
} {
  const pending: PendingApprovalView[] = [];
  const resolved: ApprovalResolvedEvent[] = [];
  const bridge = new WebApprovalBridge({
    timeoutMs,
    onPending: (item) => pending.push(item),
    onResolved: (ev) => resolved.push(ev)
  });
  return { bridge, pending, resolved };
}

/** 探测 Promise 是否仍处于挂起状态 */
async function isPending(promise: Promise<void>): Promise<boolean> {
  const marker = Symbol("pending");
  const result = await Promise.race([
    promise.then(() => "settled" as const),
    new Promise<typeof marker>((r) => setTimeout(() => r(marker), 20))
  ]);
  return result === marker;
}

describe("P16 web-approval-bridge: 挂起与用户决策", () => {
  it("已接管的审批超过普通监听器时限后仍可答复，取消时立即清理", async () => {
    const { bridge } = makeBridge(1000);
    const runtime = new PluginRuntime({ listenerTimeoutMs: 5 });
    const ui: PluginDefinition = {
      id: "approval-test-ui", version: "1.0.0", apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        ctx.onDispose(() => bridge.dispose());
        ctx.on<ApprovalUiEvent>("ui:approval:request", (event) => {
          if (event.claim?.()) {
            void bridge.handleApprovalEvent(event);
          }
        });
      }
    };
    try {
      await runtime.startAll([{ plugin: createTuiApprovalPlugin() }, { plugin: ui }]);
      const port = runtime.getService(ApprovalPortKey);
      const { request } = makeEvent().ev;
      const pending = port.requestApproval(request);
      await sleep(25);
      assert.equal(bridge.resolve(bridge.listPending()[0]!.approvalId, true), true);
      assert.equal(await pending, true);

      const abort = new AbortController();
      const cancelled = port.requestApproval(request, abort.signal);
      await sleep(0);
      assert.equal(bridge.listPending().length, 1);
      abort.abort();
      assert.equal(await cancelled, false);
      assert.deepEqual(bridge.listPending(), []);

      await runtime.unmount(ui.id);
      assert.equal(await port.requestApproval(request), false);
    } finally {
      await runtime.shutdown();
    }
  });

  it("审批前 Promise 保持挂起，resolve 后 respond(true) 且 Promise 结束", async () => {
    const { bridge, pending, resolved } = makeBridge();
    const { ev, responses } = makeEvent();
    const promise = bridge.handleApprovalEvent(ev);

    assert.equal(await isPending(promise), true);
    assert.equal(responses.length, 0); // 未决策前绝不 respond
    assert.equal(pending.length, 1);
    assert.equal(bridge.listPending().length, 1);
    const approvalId = pending[0]!.approvalId;
    assert.equal(pending[0]!.toolName, "write_file");
    assert.deepEqual(pending[0]!.diffLines, ["+ hello"]);

    assert.equal(bridge.resolve(approvalId, true), true);
    await promise;
    assert.deepEqual(responses, [true]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]!.approved, true);
    assert.equal(resolved[0]!.reason, "user");
    assert.equal(bridge.listPending().length, 0);
    // 重复决策返回 false
    assert.equal(bridge.resolve(approvalId, false), false);
    bridge.dispose();
  });

  it("拒绝决策同样闭环", async () => {
    const { bridge, pending, resolved } = makeBridge();
    const { ev, responses } = makeEvent();
    const promise = bridge.handleApprovalEvent(ev);
    bridge.resolve(pending[0]!.approvalId, false);
    await promise;
    assert.deepEqual(responses, [false]);
    assert.equal(resolved[0]!.approved, false);
    bridge.dispose();
  });

  it("scope=session 对普通操作记忆同类工具自动放行，clearSessionMemory 后失效", async () => {
    const { bridge, pending, resolved } = makeBridge();
    const first = makeEvent();
    const p1 = bridge.handleApprovalEvent(first.ev);
    assert.equal(bridge.resolve(pending[0]!.approvalId, true, "session"), true);
    await p1;
    assert.deepEqual(first.responses, [true]);

    const second = makeEvent();
    await bridge.handleApprovalEvent(second.ev);
    assert.deepEqual(second.responses, [true]);
    assert.equal(pending.length, 1); // 第二次未弹出挂起项
    assert.equal(resolved[1]!.reason, "session_memory");

    // 提权/高危操作即使曾记忆同类工具名，仍必须显式确认
    const explicit = makeEvent();
    explicit.ev.request.requireExplicitConfirm = true;
    const p3 = bridge.handleApprovalEvent(explicit.ev);
    assert.equal(await isPending(p3), true);
    bridge.resolve(pending[1]!.approvalId, true);
    await p3;

    // 清除会话记忆后再次请求恢复挂起
    bridge.clearSessionMemory();
    const fourth = makeEvent();
    const p4 = bridge.handleApprovalEvent(fourth.ev);
    assert.equal(await isPending(p4), true);
    bridge.resolve(pending[2]!.approvalId, false);
    await p4;
    bridge.dispose();
  });
});

describe("P16 web-approval-bridge: 超时 / 中止 / 卸载", () => {
  it("超时自动拒绝 reason=timeout", async () => {
    const { bridge, resolved } = makeBridge(30);
    const { ev, responses } = makeEvent();
    await bridge.handleApprovalEvent(ev);
    assert.deepEqual(responses, [false]);
    assert.equal(resolved[0]!.reason, "timeout");
    assert.equal(bridge.listPending().length, 0);
    bridge.dispose();
  });

  it("AbortSignal 触发自动拒绝 reason=aborted", async () => {
    const { bridge, resolved } = makeBridge();
    const controller = new AbortController();
    const { ev, responses } = makeEvent(controller.signal);
    const promise = bridge.handleApprovalEvent(ev);
    assert.equal(await isPending(promise), true);
    controller.abort();
    await promise;
    assert.deepEqual(responses, [false]);
    assert.equal(resolved[0]!.reason, "aborted");
    bridge.dispose();
  });

  it("已中止的 signal 立即拒绝，不产生挂起项", async () => {
    const { bridge, pending } = makeBridge();
    const controller = new AbortController();
    controller.abort();
    const { ev, responses } = makeEvent(controller.signal);
    await bridge.handleApprovalEvent(ev);
    assert.deepEqual(responses, [false]);
    assert.equal(pending.length, 0);
    bridge.dispose();
  });

  it("dispose 幂等拒绝所有挂起审批 reason=disposed", async () => {
    const { bridge, resolved } = makeBridge();
    const a = makeEvent();
    const b = makeEvent();
    const pa = bridge.handleApprovalEvent(a.ev);
    const pb = bridge.handleApprovalEvent(b.ev);
    assert.equal(bridge.listPending().length, 2);

    bridge.dispose();
    await Promise.all([pa, pb]);
    assert.deepEqual(a.responses, [false]);
    assert.deepEqual(b.responses, [false]);
    assert.equal(resolved.length, 2);
    assert.ok(resolved.every((ev) => ev.reason === "disposed"));
    assert.equal(bridge.listPending().length, 0);

    // 幂等：二次 dispose 不重复结案；卸载后新事件立即拒绝
    bridge.dispose();
    assert.equal(resolved.length, 2);
    const c = makeEvent();
    await bridge.handleApprovalEvent(c.ev);
    assert.deepEqual(c.responses, [false]);
  });
});
