import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { AgentRunnerKey } from "../../src/contracts/services.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createCalculatorToolPlugin } from "../../src/plugins/tool-calculator.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCliTuiPlugin } from "../../src/plugins/cli-tui/index.ts";
import { TuiRenderer, type TuiOutput } from "../../src/plugins/cli-tui/renderer.ts";
import { handleSlashCommand } from "../../src/plugins/cli-tui/commands.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import type { SessionService, ToolRegistry } from "../../src/contracts/services.ts";

function createBufferOutput(isTTY = false): { out: TuiOutput; text: () => string } {
  let buf = "";
  return {
    out: {
      isTTY,
      columns: 80,
      write(chunk: string) {
        buf += chunk;
      }
    },
    text: () => buf
  };
}

describe("cli-tui 插件与渲染器", () => {
  it("TuiRenderer 正确渲染欢迎框、流式增量文本、工具卡片与单轮摘要", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);

    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator", "read_file"],
      sessionCount: 0
    });
    renderer.beginTurn();
    renderer.startThinking(1);
    renderer.onTextDelta("计算");
    renderer.onTextDelta("中");
    renderer.onToolStart("c1", "calculator", '{"expression":"2+3"}');
    renderer.onToolEnd("c1", "calculator", true, "5");
    renderer.onTextDelta("结果是 5");
    renderer.onTurnEnd({
      status: "completed",
      steps: 2,
      toolCallsExecuted: 1,
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
    });
    renderer.dispose();

    const output = text();
    assert.ok(output.includes("LinCode"));
    assert.ok(output.includes("calculator, read_file"));
    assert.ok(output.includes("◆ 计算中"));
    assert.ok(output.includes("⚙ calculator"));
    assert.ok(output.includes("✓ 5"));
    assert.ok(output.includes("◆ 结果是 5"));
    assert.ok(output.includes("✓ completed"));
    assert.ok(output.includes("15 tokens"));
  });

  it("handleSlashCommand 支持 /help, /tools, /clear, /exit 与未知命令", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    let cleared = false;

    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [
        {
          name: "calculator",
          description: "计算数学表达式",
          parameters: { type: "object", properties: {} },
          execute: async () => "0"
        }
      ],
      listSpecs: () => [],
      get: () => undefined
    };

    const fakeSession: SessionService = {
      getHistory: () => [{ role: "user", content: "hello" }],
      append: () => {},
      clear: () => {
        cleared = true;
      }
    };

    const ctx = { model, tools: fakeTools, session: fakeSession, renderer, cwd: "E:\\LinCode" };

    assert.equal(handleSlashCommand("/help", ctx), "handled");
    assert.equal(handleSlashCommand("/tools", ctx), "handled");
    assert.equal(handleSlashCommand("/clear", ctx), "handled");
    assert.equal(cleared, true);
    assert.equal(handleSlashCommand("/unknown", ctx), "handled");
    assert.equal(handleSlashCommand("/exit", ctx), "exit");

    const output = text();
    assert.ok(output.includes("可用命令"));
    assert.ok(output.includes("calculator"));
    assert.ok(output.includes("会话历史已清空"));
    assert.ok(output.includes("未知命令 '/unknown'"));
  });

  it("cli-tui 插件通过 PluginRuntime 接收 agent-loop 的流式文本与工具事件", async () => {
    const { out, text } = createBufferOutput(false);
    const runtime = new PluginRuntime(() => ({
      info: () => {},
      warn: () => {},
      error: () => {}
    }));

    await runtime.startAll([
      {
        plugin: createMockModelPlugin(),
        config: {
          replies: [
            {
              content: "",
              finishReason: "tool_calls",
              toolCalls: [
                { id: "call_1", name: "calculator", rawArguments: '{"expression":"6*7"}' }
              ]
            },
            "6 乘以 7 等于 42。"
          ]
        }
      },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createCalculatorToolPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createCliTuiPlugin({ output: out, useColor: false }) }
    ]);

    const runner = runtime.getService(AgentRunnerKey);
    const result = await runner.runTurn("请计算 6*7");
    assert.equal(result.status, "completed");
    assert.equal(result.reply, "6 乘以 7 等于 42。");

    await runtime.shutdown();

    const rendered = text();
    assert.ok(rendered.includes("⚙ calculator"));
    assert.ok(rendered.includes("✓"));
    assert.ok(rendered.includes("42"));
    assert.ok(rendered.includes("◆ 6 乘以 7 等于 42。"));
    assert.ok(rendered.includes("✓ completed"));
  });

  it("TTY 模式下进入/退出 Alternate Screen Buffer 并设置终端标题", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });
    renderer.setInputState("你好", 2);
    renderer.appendUserMessage("你好");
    renderer.dispose();

    assert.ok(buf.includes("\x1b[?1049h"));
    assert.ok(buf.includes("\x1b]0;LinCode\x07"));
    assert.ok(buf.includes("█"));
    assert.ok(buf.includes("PgUp/PgDn scroll"));
    assert.ok(buf.includes("\x1b[?1049l"));
  });

  it("启用颜色时卡片内嵌套样式不会导致背景色断层", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, true);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    // 卡片内部的 \x1b[0m 后应紧跟深灰背景恢复码 \x1b[48;5;235m，且左端使用 50% 宽度蓝色竖条 ▌
    assert.ok(buf.includes("\x1b[0m\x1b[48;5;235m"));
    assert.ok(buf.includes("▌"));
    renderer.dispose();
  });

  it("TTY 模式下发出用户消息后显示 OpenCode 风格思考动画与秒级计时，回复后保留精确耗时", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.appendUserMessage("你好");
    renderer.beginTurn();
    renderer.startThinking(1);

    assert.ok(buf.includes("⠋ Thinking... 0s"));

    buf = "";
    renderer.onTextDelta("你好！");
    renderer.onTurnEnd({ status: "completed", steps: 1, toolCallsExecuted: 0 });

    assert.ok(!buf.includes("Thinking... 0s"));
    assert.ok(buf.includes("◆ 你好！"));
    assert.match(buf, /✓ completed · 1 step · 0 tools · \d+\.\d{2}s/);
    renderer.dispose();
  });

  it("对话模式顶部显示用户输入问题摘要作为会话名称，不重复显示模型信息", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    renderer.renderBanner({
      modelName: "XfyunSpark:spark-x2.6-4b",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    buf = "";
    renderer.appendUserMessage("计算1+2");
    assert.ok(buf.includes("LinCode · 计算1+2"));
    assert.ok(buf.includes(" 计算1+2 "));
    // 顶部第 1 行只保留会话摘要，不重复展示模型名
    const firstHeader = buf.split("\x1b[3;3H")[0] ?? "";
    assert.ok(!firstHeader.includes("XfyunSpark"));

    renderer.clearScreen();
    assert.ok(buf.includes("\x1b]0;LinCode\x07"));
    renderer.dispose();
  });
});
