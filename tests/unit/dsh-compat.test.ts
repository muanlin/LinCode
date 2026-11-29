import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { adaptDshPlugin, adaptPluginModule, defineTool } from "../../src/runtime/dsh-compat.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { CommandRegistryKey, ToolRegistryKey } from "../../src/contracts/services.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";

describe("DSH (deepseek-harness / Cordis 风格) 插件兼容层", () => {
  it("支持 inject + apply(ctx) + ctx.tools + ctx.commands + ctx.effect", async () => {
    const runtime = new PluginRuntime();
    let cleanedUp = false;

    const dshPlugin = adaptDshPlugin({
      name: "dsh-sample",
      inject: ["tools", "commands"],
      apply(ctx) {
        assert.equal(ctx.name, "dsh-sample");

        const unregisterTool = ctx.tools.register(
          defineTool({
            name: "dsh_ping",
            description: "DSH 风格测试工具",
            parameters: { type: "object", properties: {} },
            async execute() {
              return "pong";
            }
          })
        );
        ctx.effect(() => unregisterTool);

        const unregisterCmd = ctx.commands.register({
          name: "/ping",
          description: "DSH 测试命令",
          execute: ({ io }) => {
            io.info("pong-cmd");
          }
        });
        ctx.effect(() => {
          return () => {
            unregisterCmd();
            cleanedUp = true;
          };
        });
      }
    });

    await runtime.startAll([
      { plugin: dshPlugin },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createCommandsPlugin() }
    ]);

    const tools = runtime.getService(ToolRegistryKey);
    const commands = runtime.getService(CommandRegistryKey);
    assert.ok(tools.get("dsh_ping"));
    assert.ok(commands.get("/ping"));

    const logs: string[] = [];
    const executed = await commands.execute("/ping", process.cwd(), {
      info: (m) => logs.push(m),
      warn: () => {},
      error: () => {},
      raw: () => {}
    });
    assert.equal(executed, true);
    assert.deepEqual(logs, ["pong-cmd"]);

    await runtime.shutdown();
    assert.equal(cleanedUp, true);
    assert.equal(tools.get("dsh_ping"), undefined);
  });

  it("支持 optional inject 与未声明服务访问拦截", async () => {
    const runtime = new PluginRuntime();
    let hasCommandsInApply = true;

    const plugin = adaptDshPlugin({
      name: "dsh-optional-test",
      inject: {
        required: ["tools"],
        optional: ["commands"]
      },
      apply(ctx) {
        hasCommandsInApply = ctx.commands !== undefined;
        assert.throws(() => ctx.session, /未在 requires 中声明的服务/);
      }
    });

    await runtime.startAll([
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin }
    ]);
    assert.equal(hasCommandsInApply, false);
    await runtime.shutdown();
  });

  it("支持通过 modulePath 加载外部 DSH 命名导出模块", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-dsh-mod-"));
    const modPath = join(dir, "dsh-ext.mjs");
    await writeFile(
      modPath,
      [
        `export const name = "ext-dsh-hello";`,
        `export const inject = ["commands"];`,
        `export function apply(ctx) {`,
        `  ctx.effect(() => ctx.commands.register({`,
        `    name: "/hello-dsh",`,
        `    description: "外部 DSH 命令",`,
        `    execute: ({ io }) => io.info("hello from dsh")`,
        `  }));`,
        `}`
      ].join("\n"),
      "utf-8"
    );

    try {
      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "commands" },
            { id: "ext-dsh-hello", modulePath: modPath }
          ]
        },
        { includeCli: false, silentLogger: true }
      );

      const commands = runtime.getService(CommandRegistryKey);
      const out: string[] = [];
      await commands.execute("/hello-dsh", process.cwd(), {
        info: (m) => out.push(m),
        warn: () => {},
        error: () => {},
        raw: () => {}
      });
      assert.deepEqual(out, ["hello from dsh"]);
      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("adaptPluginModule 支持 DSH 函数式默认导出", () => {
    const fn = Object.assign(
      function fnPlugin() {},
      { id: "fn-plugin", inject: ["tools"] }
    );
    const adapted = adaptPluginModule({ default: fn }, "fallback");
    assert.equal(adapted.id, "fn-plugin");
    assert.equal(adapted.requires?.length, 1);
    assert.equal(adapted.requires?.[0]?.id, "tool.registry");
  });
});
