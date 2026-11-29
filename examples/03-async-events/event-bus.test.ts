/**
 * LinCode - P1-4 练习：EventBus 自动化测试
 * 覆盖：基本订阅派发、重复注册去重、取消监听与幂等性、异步失败隔离
 */

import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "./event-bus.ts";

interface DemoEvents {
  [key: string]: unknown;
  "turn:start": { turnId: string };
  "turn:end": { turnId: string; ok: boolean };
}

test("EventBus (TS) 注册、去重、取消与异步失败测试", async (t) => {
  await t.test("基础订阅与派发：收到强类型负载", async () => {
    const bus = new EventBus<DemoEvents>();
    const received: string[] = [];

    bus.on("turn:start", (payload) => {
      received.push(payload.turnId);
    });

    const result = await bus.emit("turn:start", { turnId: "t-1" });
    assert.deepEqual(received, ["t-1"]);
    assert.deepEqual(result, { total: 1, succeeded: 1, errors: [] });
  });

  await t.test("重复注册：同一函数引用只触发一次", async () => {
    const bus = new EventBus<DemoEvents>();
    let calls = 0;
    const handler = (): void => {
      calls += 1;
    };

    bus.on("turn:end", handler);
    bus.on("turn:end", handler);

    assert.equal(bus.listenerCount("turn:end"), 1);
    await bus.emit("turn:end", { turnId: "t-2", ok: true });
    assert.equal(calls, 1);
  });

  await t.test("取消监听与幂等性：dispose 后不再触发，重复调用 dispose 无副作用", async () => {
    const bus = new EventBus<DemoEvents>();
    let calls = 0;
    const dispose = bus.on("turn:start", () => {
      calls += 1;
    });

    await bus.emit("turn:start", { turnId: "t-3a" });
    assert.equal(calls, 1);

    dispose();
    dispose(); // 幂等验证：重复释放不报错
    assert.equal(bus.listenerCount("turn:start"), 0);

    await bus.emit("turn:start", { turnId: "t-3b" });
    assert.equal(calls, 1);
  });

  await t.test("异步失败隔离：一个监听器 reject 不影响其他监听器，且无未处理拒绝", async () => {
    const bus = new EventBus<DemoEvents>();
    const okLog: string[] = [];

    bus.on("turn:end", async () => {
      await Promise.resolve();
      throw new Error("模拟插件回调异常");
    });

    bus.on("turn:end", async (payload) => {
      await Promise.resolve();
      okLog.push(payload.turnId);
    });

    const result = await bus.emit("turn:end", { turnId: "t-4", ok: false });
    assert.equal(result.total, 2);
    assert.equal(result.succeeded, 1);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]?.message ?? "", /模拟插件回调异常/);
    assert.deepEqual(okLog, ["t-4"]);
  });

  await t.test("回调内自注销：emit 快照机制保证本轮全部完成，下轮生效", async () => {
    const bus = new EventBus<DemoEvents>();
    let countA = 0;
    let countB = 0;

    let disposeA: (() => void) | undefined;
    disposeA = bus.on("turn:start", () => {
      countA += 1;
      disposeA?.();
    });

    bus.on("turn:start", () => {
      countB += 1;
    });

    await bus.emit("turn:start", { turnId: "t-5a" });
    await bus.emit("turn:start", { turnId: "t-5b" });

    assert.equal(countA, 1);
    assert.equal(countB, 2);
  });
});
