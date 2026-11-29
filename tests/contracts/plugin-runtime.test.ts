/**
 * LinCode - P4 契约测试：覆盖 docs/PLUGIN_CONTRACT.md 第 9 节全部核心场景
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  PLUGIN_API_VERSION,
  defineServiceKey,
  type PluginDefinition
} from "../../src/contracts/plugin.ts";
import { PluginScope } from "../../src/runtime/scope.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

const LoggerKey = defineServiceKey<{ log(msg: string): void }>("logger");
const ClockKey = defineServiceKey<{ now(): number }>("clock");
const GreeterKey = defineServiceKey<{ greet(): string }>("greeter");

const silentLogger = () => ({ info: () => {}, warn: () => {}, error: () => {} });

test("P4 插件运行时契约测试", async (t) => {
  await t.test("1. 调整配置顺序不改变依赖正确的启动顺序（logger + clock -> greeter）", async () => {
    const order: string[] = [];

    const loggerPlugin: PluginDefinition = {
      id: "logger",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      activate(ctx) {
        order.push("activate:logger");
        ctx.provide(LoggerKey, { log: () => {} });
      }
    };

    const clockPlugin: PluginDefinition = {
      id: "clock",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate(ctx) {
        order.push("activate:clock");
        ctx.provide(ClockKey, { now: () => 42 });
      }
    };

    const greeterPlugin: PluginDefinition = {
      id: "greeter",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [LoggerKey, ClockKey],
      provides: [GreeterKey],
      activate(ctx) {
        order.push("activate:greeter");
        const clock = ctx.get(ClockKey);
        ctx.provide(GreeterKey, { greet: () => `time=${clock.now()}` });
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    // 故意把消费者 greeter 放在最前面
    await runtime.startAll([
      { plugin: greeterPlugin },
      { plugin: clockPlugin },
      { plugin: loggerPlugin }
    ]);

    assert.equal(order[2], "activate:greeter");
    assert.equal(runtime.getService(GreeterKey).greet(), "time=42");
    await runtime.shutdown();
  });

  await t.test("2. 两插件提供同一单值服务：启动前拒绝并指出冲突 ID", async () => {
    const p1: PluginDefinition = {
      id: "p1",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {}
    };
    const p2: PluginDefinition = {
      id: "p2",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {}
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: p1 }, { plugin: p2 }]), /p1.*p2/);
  });

  await t.test("3. 缺少服务或循环依赖：启动前拒绝并输出完整环路链", async () => {
    const missingConsumer: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ClockKey],
      activate() {}
    };
    const r1 = new PluginRuntime(silentLogger);
    await assert.rejects(() => r1.startAll([{ plugin: missingConsumer }]), /缺少必需服务/);

    const a: PluginDefinition = {
      id: "A",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      requires: [ClockKey],
      activate() {}
    };
    const b: PluginDefinition = {
      id: "B",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      requires: [LoggerKey],
      activate() {}
    };
    const r2 = new PluginRuntime(silentLogger);
    await assert.rejects(() => r2.startAll([{ plugin: a }, { plugin: b }]), /A -> B -> A/);
  });

  await t.test("4. 激活中途失败：已注册监听、服务与资源全部逆序回滚", async () => {
    const cleanupOrder: string[] = [];

    const basePlugin: PluginDefinition = {
      id: "base",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [LoggerKey],
      activate(ctx) {
        ctx.provide(LoggerKey, { log: () => {} });
        ctx.on("ping", () => {});
        ctx.onDispose(() => {
          cleanupOrder.push("base:resource");
        });
      }
    };

    const failingPlugin: PluginDefinition = {
      id: "failing",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [LoggerKey],
      activate(ctx) {
        ctx.on("ping", () => {});
        ctx.onDispose(() => {
          cleanupOrder.push("failing:resource");
        });
        throw new Error("激活中途炸裂");
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(
      () => runtime.startAll([{ plugin: basePlugin }, { plugin: failingPlugin }]),
      /激活中途炸裂/
    );

    assert.equal(runtime.listenerCount("ping"), 0);
    assert.equal(runtime.hasService(LoggerKey), false);
    assert.deepEqual(cleanupOrder, ["failing:resource", "base:resource"]);
  });

  await t.test("5. provides 声明未落实：激活失败并回滚", async () => {
    const liarPlugin: PluginDefinition = {
      id: "liar",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate() {
        // 故意不调用 ctx.provide(ClockKey, ...)
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: liarPlugin }]), /未注册该服务/);
    assert.equal(runtime.getState("liar"), "failed");
    assert.equal(runtime.hasService(ClockKey), false);
  });

  await t.test("6. API 版本不支持：执行任何插件代码前直接拒绝", async () => {
    let executed = false;
    const futurePlugin: PluginDefinition = {
      id: "future",
      version: "2.0.0",
      apiVersion: "99.0",
      activate() {
        executed = true;
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await assert.rejects(() => runtime.startAll([{ plugin: futurePlugin }]), /apiVersion/);
    assert.equal(executed, false);
  });

  await t.test("7 & 8. Scope 幂等释放与单清理异常容错", async () => {
    const scope = new PluginScope("test");
    const log: string[] = [];

    scope.add(() => {
      log.push("first");
    });
    scope.add(() => {
      log.push("second-throws");
      throw new Error("清理异常");
    });
    scope.add(() => {
      log.push("third");
    });

    const res1 = await scope.dispose();
    const res2 = await scope.dispose();

    assert.deepEqual(log, ["third", "second-throws", "first"]);
    assert.equal(res1.errors.length, 1);
    assert.equal(res2.errors.length, 1);
  });

  await t.test("9. 卸载顺序：消费者 stop() 时提供者服务仍可用，信号已取消", async () => {
    let serviceAvailableDuringStop = false;
    let signalAbortedDuringStop = false;

    const providerPlugin: PluginDefinition = {
      id: "provider",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ClockKey],
      activate(ctx) {
        ctx.provide(ClockKey, { now: () => 99 });
      }
    };

    let capturedClock: { now(): number } | undefined;
    let capturedSignal: AbortSignal | undefined;

    const consumerPlugin: PluginDefinition = {
      id: "consumer",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      requires: [ClockKey],
      activate(ctx) {
        capturedClock = ctx.get(ClockKey);
        capturedSignal = ctx.signal;
      },
      stop() {
        signalAbortedDuringStop = capturedSignal?.aborted ?? false;
        serviceAvailableDuringStop =
          runtime.hasService(ClockKey) && capturedClock?.now() === 99;
      }
    };

    const runtime = new PluginRuntime(silentLogger);
    await runtime.startAll([{ plugin: consumerPlugin }, { plugin: providerPlugin }]);
    await runtime.shutdown();

    assert.equal(signalAbortedDuringStop, true);
    assert.equal(serviceAvailableDuringStop, true);
    assert.equal(runtime.hasService(ClockKey), false);
    assert.equal(runtime.getState("consumer"), "disposed");
    assert.equal(runtime.getState("provider"), "disposed");
  });

  await t.test("10. Scope 关闭后迟到的资源登记：立即释放，不泄漏", async () => {
    const scope = new PluginScope("late-test");
    await scope.dispose();

    let lateCleaned = false;
    scope.add(() => {
      lateCleaned = true;
    });

    // 等待微任务刷新
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateCleaned, true);
  });
});
