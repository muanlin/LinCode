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
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { displayWidth, stripAnsi } from "../../src/plugins/cli-tui/ansi.ts";
import { TuiRenderer, type TuiOutput } from "../../src/plugins/cli-tui/renderer.ts";
import {
  handleSlashCommand,
  handleSlashCommandAsync,
  listAllSlashCommands
} from "../../src/plugins/cli-tui/commands.ts";
import { parseSgrMouseEvent, RawTuiInput, type SgrMouseEvent } from "../../src/plugins/cli-tui/input.ts";
import type { DialogService, ModalSpec } from "../../src/contracts/services.ts";
import { EventEmitter } from "node:events";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import {
  ApprovalPortKey,
  DialogServiceKey,
  ModeServiceKey,
  SessionServiceKey,
  ToolRegistryKey,
  type SessionService,
  type ToolRegistry
} from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { formatUnifiedDiff, buildFileDiffPreview } from "../../src/tools/diff.ts";
import { createTuiApprovalPlugin } from "../../src/plugins/approval-tui.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
    assert.ok(output.includes("Build"));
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
    assert.ok(output.includes("LinCode 诊断与帮助"));
    assert.ok(output.includes("软件版本"));
    assert.ok(output.includes("本机信息"));
    assert.ok(output.includes("当前模型"));
    assert.ok(output.includes("会话目录"));
    assert.ok(output.includes("工具目录"));
    assert.ok(output.includes("命令列表"));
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
    assert.ok(rendered.includes("42"));
    assert.ok(rendered.includes("◆ 6 乘以 7 等于 42。"));
    assert.ok(rendered.includes("Build"));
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
    assert.ok(buf.includes("tab mode"));
    assert.ok(buf.includes("ctrl+c exit"));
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
    assert.match(buf, /Build · 1 step · 0 tools · \d+\.\d{2}s/);
    renderer.dispose();
  });

  it("对话模式终端标题同步显示问题摘要，宽屏下在右侧边栏头部展示且不在主区顶部重复", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 26,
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
    // 宽屏下会话标题渲染在右侧边栏头部，主区第 1 行 (1;3H) 不再重复输出
    assert.ok(!buf.includes("\x1b[1;3H 计算1+2 "));
    assert.ok(buf.includes("\x1b[2;85H  计算1+2"));

    renderer.clearScreen();
    assert.ok(buf.includes("\x1b]0;LinCode\x07"));
    renderer.dispose();
  });

  it("parseSgrMouseEvent 正确解析 SGR 左键点击与滚轮事件", () => {
    assert.deepEqual(parseSgrMouseEvent("\x1b[<0;15;22M"), {
      kind: "press",
      button: "left",
      x: 15,
      y: 22
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<0;15;22m"), {
      kind: "release",
      button: "left",
      x: 15,
      y: 22
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<64;8;10M"), {
      kind: "wheel",
      button: "wheelUp",
      x: 8,
      y: 10
    });
    assert.deepEqual(parseSgrMouseEvent("\x1b[<65;8;10M"), {
      kind: "wheel",
      button: "wheelDown",
      x: 8,
      y: 10
    });
    assert.equal(parseSgrMouseEvent("invalid"), undefined);
  });

  it("TTY 模式下启用/退出 SGR 鼠标追踪，并支持斜杠命令弹窗渲染与命中测试 (hitTest)", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 26,
      write: (text) => {
        buf += text;
      }
    };
    const renderer = new TuiRenderer(ttyOut, false);
    renderer.enterAltScreen();
    assert.ok(buf.includes("\x1b[?1000h\x1b[?1006h"));

    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    const cmds = listAllSlashCommands();
    buf = "";
    renderer.setInputState("/he", 3);
    renderer.setPopupState(cmds, 1);

    assert.ok(buf.includes("Commands"));
    assert.ok(buf.includes("/help"));
    assert.ok(buf.includes(`▌ ${cmds[1]!.name}`));
    assert.ok(cmds.findIndex((c) => c.name === "/help") < cmds.findIndex((c) => c.name === "/tools"));
    assert.ok(!buf.includes("╭─"));

    // 欢迎模式下 totalH=15, startRow=4, cardTop=12, boxH=6+4=10 -> 弹窗 top=2
    // row 2=上边界留白, 3=标题(Commands), 4=标题下空行, 5=第 0 项, 6=第 1 项
    const hitItem = renderer.hitTest(8, 6);
    assert.equal(hitItem.target, "popup_item");
    if (hitItem.target === "popup_item") {
      assert.equal(hitItem.index, 1);
      assert.equal(hitItem.item.name, cmds[1]!.name);
    }

    // 欢迎模式下 cardW = 72, cardLeft = 5, cardTop = 12，输入文本起始列 cardLeft(5) + 3 = 8，点击第 10 列应定位光标到索引 2
    const hitInput = renderer.hitTest(10, 13);
    assert.equal(hitInput.target, "input");
    if (hitInput.target === "input") {
      assert.equal(hitInput.cursorIndex, 2);
    }

    assert.equal(renderer.hitTest(1, 1).target, "outside");

    // 彩色模式下输入与弹窗叠加：背景被暗化，同时输入卡片、弹窗和光标均保持高亮，标题为加粗蓝色，候选项为蓝色 (38;5;75)
    let colorBuf = "";
    const colorRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 80,
        rows: 26,
        write: (text) => {
          colorBuf += text;
        }
      },
      true
    );
    colorRenderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });
    colorBuf = "";
    colorRenderer.setInputState("/he", 3);
    colorRenderer.setPopupState(cmds, 0);
    assert.ok(colorBuf.includes("\x1b[2m"));
    assert.ok(colorBuf.includes("\x1b[?25h"));
    const afterBgReset = colorBuf.split("\x1b[0m\x1b[2m").at(-1) ?? "";
    assert.ok(afterBgReset.includes("/he"));
    assert.ok(afterBgReset.includes("\x1b[1m\x1b[38;5;75mCommands"));
    assert.ok(afterBgReset.includes("38;5;75m/help"));
    assert.ok(afterBgReset.includes("38;5;245m"));

    buf = "";
    renderer.exitAltScreen();
    assert.ok(buf.includes("\x1b[?1006l\x1b[?1000l"));
    renderer.dispose();
    colorRenderer.dispose();
  });

  it("RawTuiInput 在弹窗打开时支持上下键导航、Tab 补全、Esc 关闭与鼠标事件分发", () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    const events: string[] = [];
    const mouseEvents: SgrMouseEvent[] = [];
    let popupOpen = true;

    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: (text, cursor) => events.push(`change:${text}@${cursor}`),
      onSubmit: (text) => events.push(`submit:${text}`),
      onInterrupt: () => events.push("interrupt"),
      onScroll: (d) => events.push(`scroll:${d}`),
      onClear: () => events.push("clear"),
      isPopupOpen: () => popupOpen,
      onPopupNavigate: (d) => events.push(`nav:${d}`),
      onPopupConfirm: (mode) => {
        events.push(`confirm:${mode}`);
        return true;
      },
      onPopupDismiss: () => {
        popupOpen = false;
        events.push("dismiss");
      },
      onMouse: (ev) => mouseEvents.push(ev)
    });

    input.start();
    fakeStdin.emit("keypress", undefined, { name: "down" });
    fakeStdin.emit("keypress", undefined, { name: "up" });
    fakeStdin.emit("keypress", undefined, { name: "tab" });
    fakeStdin.emit("keypress", undefined, { name: "escape" });
    fakeStdin.emit("keypress", undefined, { sequence: "\x1b[<0;10;12M" });
    input.stop();

    assert.deepEqual(events, ["nav:1", "nav:-1", "confirm:tab", "dismiss"]);
    assert.deepEqual(mouseEvents, [{ kind: "press", button: "left", x: 10, y: 12 }]);
  });

  it("居中顶层模态弹窗 (Modal) 支持居中渲染、关闭按钮与按钮/条目点击命中，且不污染对话区", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 80,
      rows: 24,
      write: (text) => {
        buf += text;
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
    renderer.appendUserMessage("你好");

    buf = "";
    renderer.setModalState({
      title: "Search sessions",
      subtitle: "Sessions (2) · active: default",
      searchable: true,
      query: "",
      items: [
        { id: "default", label: "default", badge: "*", description: "3 msgs · 你好" },
        { id: "demo", label: "demo", description: "7 msgs · 测试" }
      ],
      selectedIndex: 0,
      scrollOffset: 0,
      actions: [
        { key: "switch", label: "enter switch" },
        { key: "export", label: "ctrl+e export" }
      ]
    });

    assert.ok(buf.includes("Search sessions"));
    assert.ok(buf.includes("esc"));
    assert.ok(buf.includes("▌  • default"));
    assert.ok(buf.includes("*"));
    assert.ok(buf.includes("enter switch"));

    // 验证点击弹窗外部返回 outside
    assert.equal(renderer.hitTest(1, 1).target, "outside");

    // 居中计算：cols=80 -> modalW=52 -> left=15; rows=24, bodyCount=2, overhead=9 -> modalH=11 -> top=7
    // top(7)=上边界留白, 8=标题/esc行, 9=标题下空行, 10=搜索行, 11=搜索下空行, 12=subtitle, 13=第0项(default), 14=第1项(demo), 15=留白, 16=actions, 17=下边界留白
    // esc 位于 left(15) + modalW(52) - 2 - 3 = 62..64
    const hitClose = renderer.hitTest(63, 8);
    assert.equal(hitClose.target, "modal_close");

    const hitItem1 = renderer.hitTest(25, 14);
    assert.equal(hitItem1.target, "modal_item");
    if (hitItem1.target === "modal_item") {
      assert.equal(hitItem1.index, 1);
      assert.equal(hitItem1.item.id, "demo");
    }

    const hitAction = renderer.hitTest(18, 16);
    assert.equal(hitAction.target, "modal_action");
    if (hitAction.target === "modal_action") {
      assert.equal(hitAction.key, "switch");
    }

    renderer.dispose();
  });

  it("RawTuiInput 从原始 data 流完整剥离 SGR 鼠标序列（含分片与移动事件），绝不泄漏 0;24;10M 到输入框或弹窗", async () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    const modalKeys: string[] = [];
    const textChanges: string[] = [];
    const mouseEvents: SgrMouseEvent[] = [];
    let modalOpen = true;

    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: (text) => textChanges.push(text),
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isModalOpen: () => modalOpen,
      onModalKey: (str, key) => {
        modalKeys.push(str ?? key.name ?? "");
      },
      onMouse: (ev) => mouseEvents.push(ev)
    });

    input.start();
    // 模拟真实终端发来的连续点击、移动与跨 chunk 分片的滚轮事件，夹杂正常按键 "ab"
    fakeStdin.emit("data", Buffer.from("\x1b[<0;24;10M\x1b[<0;24;10m\x1b[<35;12;12Ma\x1b[<64;59"));
    fakeStdin.emit("data", Buffer.from(";10Mb"));
    await new Promise((r) => setTimeout(r, 20));

    // 关闭弹窗后再发送鼠标点击与正常输入 "c"
    modalOpen = false;
    fakeStdin.emit("data", Buffer.from("\x1b[<0;15;20Mc"));
    await new Promise((r) => setTimeout(r, 20));
    input.stop();

    // 弹窗仅收到真实按键 "a" 与 "b"，绝不包含 "0;24;10M"
    assert.deepEqual(modalKeys, ["a", "b"]);
    // 聊天输入框仅收到 "c"
    assert.deepEqual(textChanges, ["c"]);
    // 4 个有效鼠标事件全部正确解析（35 移动事件被过滤且未泄漏）
    assert.deepEqual(mouseEvents, [
      { kind: "press", button: "left", x: 24, y: 10 },
      { kind: "release", button: "left", x: 24, y: 10 },
      { kind: "wheel", button: "wheelUp", x: 59, y: 10 },
      { kind: "press", button: "left", x: 15, y: 20 }
    ]);
  });

  it("文本弹窗支持长内容滚动与二级菜单导航 (canGoBack / ← back / lines scroll)", () => {
    let buf = "";
    const renderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 80,
        rows: 18,
        write: (text) => {
          buf += text;
        }
      },
      false
    );
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0
    });

    const lines = Array.from({ length: 15 }, (_, i) => `Detail line ${i + 1}`);
    renderer.setModalState({
      title: "二级详情",
      canGoBack: true,
      query: "",
      items: [],
      selectedIndex: 0,
      scrollOffset: 0,
      lines,
      footerHint: "↑/↓ 滚动"
    });

    assert.ok(buf.includes("← back"));
    assert.ok(buf.includes("Detail line 1"));
    assert.ok(!buf.includes("Detail line 12"));
    assert.ok(renderer.getModalMaxScroll() > 0);

    // 向下滚动 4 行后应显示后面的行，且范围提示更新
    buf = "";
    renderer.setModalState({
      title: "二级详情",
      canGoBack: true,
      query: "",
      items: [],
      selectedIndex: 0,
      scrollOffset: 4,
      lines,
      footerHint: "↑/↓ 滚动"
    });
    assert.ok(buf.includes("Detail line 5"));
    assert.ok(buf.includes("5-"));

    // 验证 ← back 点击命中
    // cols=80 -> modalW=52 -> left=15; rows=18 -> bodyCount=6, overhead=6 -> modalH=12 -> top=4
    // row 4=顶部留白, row 5=标题 + "← back  esc"
    // rightControls="← back  esc"(11 cols), controlsStart = 15 + 2 + 48 - 11 = 54
    const hitBack = renderer.hitTest(55, 5);
    assert.equal(hitBack.target, "modal_back");

    // 验证 /help 在提供 DialogService 时构建 7 个分类并支持钻取二级/三级菜单
    const stack: ModalSpec[] = [];
    const fakeDialog: DialogService = {
      openModal: (spec) => {
        stack.length = 0;
        stack.push(spec);
      },
      pushModal: (spec) => {
        stack.push(spec);
      },
      popModal: () => {
        stack.pop();
      },
      updateModal: () => {},
      closeModal: () => {
        stack.length = 0;
      },
      isModalOpen: () => stack.length > 0
    };

    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [
        {
          name: "calculator",
          description: "四则运算",
          parameters: { type: "object", properties: { expr: { type: "string" } } },
          execute: async () => "0"
        }
      ],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [{ role: "user", content: "hi" }],
      append: () => {},
      clear: () => {}
    };

    handleSlashCommand("/help", {
      renderer,
      model: new MockModelProvider(["ok"]),
      tools: fakeTools,
      session: fakeSession,
      dialog: fakeDialog,
      cwd: "E:\\LinCode"
    });

    assert.equal(stack.length, 1);
    const level1 = stack[0]!;
    assert.equal(level1.title, "诊断与帮助 (/help)");
    assert.equal(level1.items?.length, 8);

    // 选中「工具目录」进入二级菜单，再选中 calculator 进入三级 Schema 详情
    const toolsCat = level1.items!.find((i) => i.id === "tools")!;
    level1.onSelect?.(toolsCat);
    assert.equal(stack.length, 2);
    assert.match(stack[1]!.title, /工具目录/);

    assert.equal(stack[1]!.items![0]!.isHeader, true);
    assert.match(stack[1]!.items![0]!.label, /^系统工具 \(\d+\)$/);
    assert.equal(stack[1]!.items![1]!.isHeader, true);
    assert.equal(stack[1]!.items![1]!.label, "");
    const calcItem = stack[1]!.items![2]!;
    assert.equal(calcItem.label, "calculator");
    assert.equal(calcItem.description, "基础四则运算");
    stack[1]!.onSelect?.(calcItem);
    assert.equal(stack.length, 3);
    assert.equal(stack[2]!.title, "工具详情: calculator");
    assert.ok(stack[2]!.lines!.some((l) => l.includes('"expr"')));

    renderer.dispose();
  });

  it("RawTuiInput 在弹窗打开时按下 Esc 应快速触发无 500ms 延迟", async () => {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let escAt: number | undefined;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isModalOpen: () => true,
      onModalKey: (_str, key) => {
        if (key.name === "escape") {
          escAt = Date.now();
        }
      }
    });

    input.start();
    const t0 = Date.now();
    fakeStdin.emit("data", Buffer.from("\x1b"));
    await new Promise((r) => setTimeout(r, 80));
    input.stop();

    assert.notEqual(escAt, undefined);
    assert.ok(escAt! - t0 < 100, `Esc 响应耗时过长: ${escAt! - t0}ms`);
  });

  it("formatUnifiedDiff 与 buildFileDiffPreview 正确生成新建与修改文件的 Diff 预览", async () => {
    const newDiff = formatUnifiedDiff(null, "line1\nline2");
    assert.ok(newDiff[0]!.includes("新建文件"));
    assert.deepEqual(newDiff.slice(1), ["+ line1", "+ line2"]);

    const sameDiff = formatUnifiedDiff("a\nb", "a\nb");
    assert.deepEqual(sameDiff, ["(文件内容无变更)"]);

    const editDiff = formatUnifiedDiff("alpha\nbeta\ngamma", "alpha\nBETA\ngamma");
    assert.ok(editDiff.includes("- beta"));
    assert.ok(editDiff.includes("+ BETA"));

    const dir = await mkdtemp(join(tmpdir(), "lincode-diff-"));
    try {
      await writeFile(join(dir, "demo.txt"), "hello\nworld", "utf-8");
      const fileDiff = await buildFileDiffPreview(dir, "demo.txt", "hello\nlincode");
      assert.ok(fileDiff.includes("- world"));
      assert.ok(fileDiff.includes("+ lincode"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("TuiRenderer 支持工具输出折叠/展开 (Ctrl+O) 与混合预览审批弹窗渲染", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.beginTurn();
    renderer.onToolStart("call-1", "read_file", '{"path":"a.ts"}');
    renderer.onToolEnd("call-1", "read_file", true, "line1...", "line1\nline2\nline3\nline4");

    assert.ok(buf.includes("[Ctrl+O 展开]"));
    assert.ok(!buf.includes("line3"));

    buf = "";
    assert.equal(renderer.toggleToolOutputs(), true);
    assert.ok(buf.includes("[Ctrl+O 收起]"));
    assert.ok(buf.includes("line3"));

    buf = "";
    assert.equal(renderer.toggleToolOutputs(), true);
    assert.ok(buf.includes("[Ctrl+O 展开]"));

    // 同时包含 lines (Diff) 与 items (审批选项) 的居中弹窗均应渲染出来
    buf = "";
    renderer.setModalState({
      title: "权限审批 (Approval)",
      query: "",
      lines: ["工具: write_file", "+ added line", "- removed line"],
      items: [
        { id: "allow", label: "允许执行", description: "仅本次放行" },
        { id: "allow_session", label: "本次会话始终允许", description: "自动放行" }
      ],
      selectedIndex: 0,
      scrollOffset: 0
    });
    assert.ok(buf.includes("+ added line"));
    assert.ok(buf.includes("本次会话始终允许"));
    renderer.dispose();
  });

  it("/keys 命令与 RawTuiInput Ctrl+O / Ctrl+K 快捷键触发正常工作", () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };

    assert.equal(
      handleSlashCommand("/keys", { model, tools: fakeTools, session: fakeSession, renderer, cwd: "E:\\LinCode" }),
      "handled"
    );
    const output = text();
    assert.ok(output.includes("LinCode 快捷键面板"));
    assert.ok(output.includes("Ctrl+O"));
    assert.ok(output.includes("Ctrl+K / F1"));

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let toggledTools = 0;
    let openedShortcuts = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onToggleToolOutputs: () => {
        toggledTools += 1;
      },
      onOpenShortcuts: () => {
        openedShortcuts += 1;
      }
    });

    input.start();
    fakeStdin.emit("data", Buffer.from("\x0f")); // Ctrl+O
    fakeStdin.emit("data", Buffer.from("\x0b")); // Ctrl+K
    input.stop();

    assert.equal(toggledTools, 1);
    assert.equal(openedShortcuts, 1);
  });

  it("cli-tui 审批弹窗支持 Diff 预览与「本次会话始终允许」记忆，且切换会话后清空记忆", async () => {
    let modalSpec: ModalSpec | undefined;
    let emitEvent: (<T>(event: string, payload: T) => Promise<void>) | undefined;
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 96,
      rows: 28,
      write: () => {}
    };

    const busProbePlugin: PluginDefinition = {
      id: "test-bus-probe",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      activate(ctx) {
        emitEvent = (event, payload) => ctx.emit(event, payload);
      }
    };

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createMockModelPlugin(), config: { replies: ["ok"] } },
      { plugin: createTuiApprovalPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createMemorySessionPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin() },
      { plugin: createModeManagerPlugin() },
      { plugin: createDialogSelectorPlugin() },
      { plugin: busProbePlugin },
      { plugin: createCliTuiPlugin({ output: ttyOut, useColor: false }) }
    ]);

    const approval = runtime.getService(ApprovalPortKey);
    const dialog = runtime.getService(DialogServiceKey);
    const origOpen = dialog.openModal.bind(dialog);
    dialog.openModal = (spec) => {
      modalSpec = spec;
      origOpen(spec);
    };

    const req1 = approval.requestApproval({
      toolName: "write_file",
      targetScope: "demo.ts",
      summary: "写入 demo.ts",
      argsHash: "abcdef0123456789",
      diffLines: ["- old", "+ new"]
    });
    await new Promise((r) => setTimeout(r, 10));

    // 首次弹窗应包含 Diff 预览与 allow_session 选项
    assert.ok(modalSpec?.lines?.includes("+ new"));
    const alwaysOpt = modalSpec?.items?.find((i) => i.id === "allow_session");
    assert.ok(alwaysOpt);
    modalSpec?.onSelect?.(alwaysOpt!);
    assert.equal(await req1, true);

    // 第二次同工具审批应自动放行，不再打开弹窗
    modalSpec = undefined;
    const ok2 = await approval.requestApproval({
      toolName: "write_file",
      targetScope: "other.ts",
      summary: "写入 other.ts",
      argsHash: "1111222233334444"
    });
    assert.equal(modalSpec, undefined);
    assert.equal(ok2, true);

    // 切换会话后应清空记忆，再次请求审批需重新弹窗
    await emitEvent!("session:switched", { sessionId: "new-session" });
    const req3 = approval.requestApproval({
      toolName: "write_file",
      targetScope: "third.ts",
      summary: "写入 third.ts",
      argsHash: "5555666677778888"
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.notEqual(modalSpec, undefined);
    const currentModal = modalSpec as ModalSpec | undefined;
    const denyOpt = currentModal?.items?.find((i) => i.id === "deny");
    currentModal?.onSelect?.(denyOpt!);
    assert.equal(await req3, false);

    await runtime.shutdown();
  });

  it("TuiRenderer 输入框右下角渲染权限档位且支持 hitTest 命中与 Ctrl+P / Shift+Tab 触发", () => {
    let buf = "";
    const out: TuiOutput = {
      isTTY: true,
      columns: 90,
      rows: 24,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(out, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    assert.ok(buf.includes("⚑ 每次询问 ▾"));

    // 欢迎模式下 cols=90, rows=24 -> cardW=76, cardLeft=8, cardTop=11, permRow=14
    const hitPerm = renderer.hitTest(76, 14);
    assert.equal(hitPerm.target, "input_permission");
    assert.equal(renderer.hitTest(76, 12).target, "input");

    buf = "";
    renderer.setPermissionMode("auto-safe");
    assert.ok(buf.includes("◈ 自动审批 ▾"));

    buf = "";
    renderer.setPermissionMode("allow-all");
    assert.ok(buf.includes("▲ 全部允许 ▾"));

    buf = "";
    renderer.setPermissionMode("deny-all");
    assert.ok(buf.includes("⊘ 严格拦截 ▾"));

    // 展开右下角锚定权限浮层（非全屏居中弹窗）并验证 hitTest 命中 perm_item 且不遮挡输入卡
    buf = "";
    renderer.setPermissionMode("ask");
    renderer.setPermissionPopupState(true, 1);
    assert.ok(buf.includes("权限策略"));
    assert.ok(buf.includes("⚑ 每次询问 ▴"));
    assert.ok(!buf.includes("权限档位选择"));
    // rows=24 欢迎页 spaceAbove=9 < 12，走紧凑单行模式: top=3, itemStartRow=6, 选项1在 row 7
    const hitPermItem = renderer.hitTest(60, 7);
    assert.equal(hitPermItem.target, "perm_item");
    if (hitPermItem.target === "perm_item") {
      assert.equal(hitPermItem.mode, "auto-safe");
    }
    renderer.setPermissionPopupState(false);

    // 高度充足（如 rows=32）时展示两行完整副标题且不截断
    let tallBuf = "";
    const tallRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 96,
        rows: 32,
        write(chunk: string) {
          tallBuf += chunk;
        }
      },
      false
    );
    tallRenderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    tallBuf = "";
    tallRenderer.setPermissionPopupState(true, 0);
    assert.ok(tallBuf.includes("写入与命令均弹窗确认"));
    assert.ok(tallBuf.includes("安全写入与只读命令自动放行"));
    tallRenderer.dispose();

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;

    let pickerOpened = 0;
    let permCycled = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onOpenPermissionPicker: () => {
        pickerOpened += 1;
      },
      onCyclePermission: () => {
        permCycled += 1;
      }
    });

    input.start();
    fakeStdin.emit("keypress", undefined, { name: "p", ctrl: true });
    fakeStdin.emit("keypress", undefined, { name: "tab", shift: true });
    input.stop();

    assert.equal(pickerOpened, 1);
    assert.equal(permCycled, 1);
    renderer.dispose();
  });

  it("宽屏会话模式常驻渲染右侧边栏（含任务规划与文件变更）且支持 Ctrl+B 折叠切换", () => {
    let buf = "";
    const wideOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(wideOut, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["calculator"],
      sessionCount: 0,
      mode: "build",
      permissionMode: "ask"
    });
    // 欢迎页不展示侧边栏
    assert.equal(renderer.isSidebarVisible(), false);

    buf = "";
    renderer.appendUserMessage("开发侧边栏");
    assert.equal(renderer.isSidebarVisible(), true);
    assert.equal(renderer.getSidebarWidth(), 36);
    assert.ok(buf.includes("▼ 任务规划"));
    assert.ok(buf.includes("▼ 文件变更"));

    buf = "";
    renderer.setTaskPlanData(
      {
        goal: "实现分栏工作台",
        steps: [
          { id: "s1", title: "调整布局", status: "done" },
          { id: "s2", title: "渲染进度", status: "in_progress", preview: "正在绘制进度条与当前步骤" },
          { id: "s3", title: "补充测试", status: "pending" }
        ],
        updatedAt: new Date().toISOString()
      },
      [
        {
          path: "src/renderer.ts",
          kind: "edit",
          addedLines: 18,
          removedLines: 4,
          diffLines: ["+ new line"],
          updatedAt: new Date().toISOString()
        }
      ]
    );
    assert.ok(buf.includes("开发侧边栏"));
    assert.ok(buf.includes("实现分栏工作台"));
    assert.ok(buf.includes("1/3 · 33%"));
    assert.ok(buf.includes("━"));
    assert.ok(buf.includes("✓ 调整布局"));
    assert.ok(buf.includes("▸ 渲染进度"));
    assert.ok(buf.includes("正在绘制进度条与当前步骤"));
    assert.ok(buf.includes("src/renderer.ts"));
    assert.ok(buf.includes("+18 -4"));

    // Ctrl+B 折叠与展开
    assert.equal(renderer.toggleSidebar(), false);
    assert.equal(renderer.isSidebarVisible(), false);
    assert.equal(renderer.toggleSidebar(), true);
    assert.equal(renderer.isSidebarVisible(), true);

    // 窄屏 (80 列) 自动折叠
    const narrowRenderer = new TuiRenderer(
      { isTTY: true, columns: 80, rows: 24, write: () => {} },
      false
    );
    narrowRenderer.appendUserMessage("hi");
    assert.equal(narrowRenderer.isSidebarVisible(), false);

    // RawTuiInput Ctrl+B 在空闲与生成中均触发 onToggleSidebar
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let busy = false;
    let toggled = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => busy,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onToggleSidebar: () => {
        toggled += 1;
      }
    });
    input.start();
    fakeStdin.emit("keypress", undefined, { name: "b", ctrl: true });
    busy = true;
    fakeStdin.emit("keypress", undefined, { name: "b", ctrl: true });
    input.stop();
    assert.equal(toggled, 2);

    narrowRenderer.dispose();
    renderer.dispose();
  });

  it("P12-3 侧边栏支持文件切换、内联行级 Diff 预览、hitTest 与 /diff / Ctrl+G", () => {
    let buf = "";
    const wideOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write(chunk: string) {
        buf += chunk;
      }
    };
    const renderer = new TuiRenderer(wideOut, false);
    renderer.renderBanner({
      modelName: "mock",
      cwd: "E:\\LinCode",
      toolNames: ["edit_file"],
      sessionCount: 0
    });
    renderer.appendUserMessage("查看 Diff");

    buf = "";
    renderer.setTaskPlanData(
      { steps: [], updatedAt: new Date().toISOString() },
      [
        {
          path: "src/a.ts",
          kind: "edit",
          addedLines: 2,
          removedLines: 1,
          diffLines: ["- const a = 1;", "+ const a = 2;", "+ const b = 3;"],
          updatedAt: new Date().toISOString()
        },
        {
          path: "src/b.ts",
          kind: "create",
          addedLines: 1,
          removedLines: 0,
          diffLines: ["@@ 新建文件 (1 行) @@", "+ export const b = true;"],
          updatedAt: new Date().toISOString()
        }
      ]
    );

    // 倒序默认聚焦最新文件 src/b.ts，内联展示其 Diff
    assert.ok(buf.includes("Diff · src/b.ts"));
    assert.ok(buf.includes("+ export const b = true;"));

    // 切换到第 1 项 (src/a.ts) 后内联 Diff 随之切换
    buf = "";
    renderer.selectSidebarFile(1);
    assert.ok(buf.includes("Diff · src/a.ts"));
    assert.ok(buf.includes("- const a = 1;"));
    assert.ok(buf.includes("+ const b = 3;"));

    // 验证 hitTest 可命中侧边栏文件行与 Diff 预览区
    // sidebarLeft = 120 - 36 + 1 = 85; row 2=title, 3=context, 4="", 5=task header, 6=暂无, 7="", 8=files header, 9=src/b.ts, 10=src/a.ts, 11="", 12=Diff · src/a.ts, 13=- const a = 1;
    const hitFile0 = renderer.hitTest(95, 9);
    assert.equal(hitFile0.target, "sidebar_file");
    if (hitFile0.target === "sidebar_file") {
      assert.equal(hitFile0.path, "src/b.ts");
    }
    assert.equal(renderer.hitTest(95, 13).target, "sidebar_diff");

    // /diff 非 TTY 输出与 Ctrl+G 触发
    const { out: plainOut, text: plainText } = createBufferOutput(false);
    const plainRenderer = new TuiRenderer(plainOut, false);
    const fakeTaskPlan = {
      getPlan: () => ({ steps: [], updatedAt: "" }),
      setPlan: () => ({ steps: [], updatedAt: "" }),
      clearPlan: () => {},
      onPlanChange: () => () => {},
      getFileChanges: () => renderer.getOrderedFileChanges().slice().reverse(),
      recordFileChange: () => {
        throw new Error("unused");
      },
      clearFileChanges: () => {},
      onFileChanges: () => () => {}
    };
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };
    assert.equal(
      handleSlashCommand("/diff", {
        model: new MockModelProvider(["ok"]),
        tools: fakeTools,
        session: fakeSession,
        renderer: plainRenderer,
        taskPlan: fakeTaskPlan,
        cwd: "E:\\LinCode"
      }),
      "handled"
    );
    assert.ok(plainText().includes("文件变更 Diff (2 个文件)"));
    assert.ok(plainText().includes("+ export const b = true;"));

    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {}
    }) as unknown as NodeJS.ReadStream;
    let openedDiff = 0;
    const input = new RawTuiInput(fakeStdin, {
      isBusy: () => false,
      onChange: () => {},
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      onOpenDiffViewer: () => {
        openedDiff += 1;
      }
    });
    input.start();
    fakeStdin.emit("keypress", undefined, { name: "g", ctrl: true });
    input.stop();
    assert.equal(openedDiff, 1);

    renderer.dispose();
  });

  it("handleSlashCommandAsync 支持 /diff 与 /keys，且 loadSessionMessages 正确重置 tokens 并还原工具调用历史", async () => {
    const { out, text } = createBufferOutput(false);
    const renderer = new TuiRenderer(out, false);
    const model = new MockModelProvider(["ok"]);
    const fakeTools: ToolRegistry = {
      register: () => () => {},
      list: () => [],
      listSpecs: () => [],
      get: () => undefined
    };
    const fakeSession: SessionService = {
      getHistory: () => [],
      append: () => {},
      clear: () => {}
    };

    await handleSlashCommandAsync("/diff", {
      model,
      tools: fakeTools,
      session: fakeSession,
      renderer,
      cwd: "E:\\LinCode"
    });
    await handleSlashCommandAsync("/keys", {
      model,
      tools: fakeTools,
      session: fakeSession,
      renderer,
      cwd: "E:\\LinCode"
    });

    const outText = text();
    assert.ok(!outText.includes("未知命令"));
    assert.ok(outText.includes("当前会话尚未修改或创建任何工作区文件"));
    assert.ok(outText.includes("LinCode 快捷键面板"));

    // 验证会话切换时 lastTokens 重置与工具历史还原
    let ttyBuf = "";
    const ttyRenderer = new TuiRenderer(
      {
        isTTY: true,
        columns: 120,
        rows: 26,
        write: (c) => {
          ttyBuf += c;
        }
      },
      false
    );
    ttyRenderer.beginTurn();
    ttyRenderer.onTurnEnd({
      status: "completed",
      steps: 1,
      toolCallsExecuted: 0,
      usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 }
    });
    assert.equal(ttyRenderer.getLastTokens(), 150);

    ttyBuf = "";
    ttyRenderer.loadSessionMessages(
      [
        { role: "user", content: "读取 README" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "tc1", name: "read_file", rawArguments: '{"path":"README.md"}' }]
        },
        { role: "tool", toolCallId: "tc1", content: "# LinCode" },
        { role: "assistant", content: "已读取完成。" }
      ],
      "alpha",
      0
    );
    assert.equal(ttyRenderer.getLastTokens(), 0);
    assert.ok(ttyBuf.includes("⚙ read_file"));
    assert.ok(ttyBuf.includes("✓ # LinCode"));
    assert.ok(ttyBuf.includes("已读取完成。"));

    ttyRenderer.dispose();
    renderer.dispose();
  });

  it("弹窗启用 ANSI 颜色且含长 badge 时选项列对齐、badge 右对齐且不截断转义序列", () => {
    let buf = "";
    const ttyOut: TuiOutput = {
      isTTY: true,
      columns: 120,
      rows: 28,
      write: (c) => {
        buf += c;
      }
    };
    const renderer = new TuiRenderer(ttyOut, true);
    renderer.renderBanner({
      modelName: "XfyunSpark:spark-x2.6-4b",
      cwd: "E:\\LinCode",
      toolNames: ["read_file"],
      sessionCount: 0,
      mode: "build"
    });

    buf = "";
    renderer.setModalState({
      title: "切换模型与提供商 (Models)",
      searchable: true,
      query: "",
      selectedIndex: 1,
      scrollOffset: 0,
      items: [
        { id: "__h1", label: "DeepSeek", isHeader: true },
        {
          id: "deepseek/deepseek-chat",
          label: "deepseek-chat",
          description: "DeepSeek 通用对话与工具调用",
          badge: "需 DEEPSEEK_API_KEY"
        },
        {
          id: "glm/glm-4.5-air",
          label: "glm-4.5-air",
          description: "GLM-4.5-Air 轻量高性价比",
          badge: "需 ZHIPU_API_KEY"
        },
        {
          id: "xfyun/spark-x2.6-4b",
          label: "spark-x2.6-4b",
          description: "星火 X2.6-4B（端侧轻量）",
          badge: "✓ 当前"
        }
      ]
    });

    // 确认没有被截断的未闭合 CSI 序列（如 \x1b[0...）
    assert.equal(buf.includes("\x1b[0..."), false);

    const plain = stripAnsi(buf).replace(/\x1b\[\?25[lh]/g, "");
    const lines = plain.split(/\x1b\[[0-9;]*H/).filter((l) => l.trim().length > 0);
    const dsLine = lines.find((l) => l.includes("deepseek-chat"));
    const glmLine = lines.find((l) => l.includes("glm-4.5-air"));
    const xfLine = lines.find((l) => l.includes("spark-x2.6-4b"));

    assert.ok(dsLine, "应完整渲染 deepseek-chat 名称而不被 badge 挤掉");
    assert.ok(glmLine, "应完整渲染 glm-4.5-air 名称");
    assert.ok(xfLine, "应完整渲染 spark-x2.6-4b 名称");

    // 3 行整行显示宽度必须完全相等（实心背景填充无缺口）
    assert.equal(displayWidth(dsLine!), displayWidth(glmLine!));
    assert.equal(displayWidth(glmLine!), displayWidth(xfLine!));

    // 描述起始列也严格对齐
    assert.equal(
      dsLine!.indexOf("DeepSeek 通用对话"),
      glmLine!.indexOf("GLM-4.5-Air 轻量")
    );
    assert.equal(
      glmLine!.indexOf("GLM-4.5-Air 轻量"),
      xfLine!.indexOf("星火 X2.6-4B")
    );

    renderer.dispose();
  });
});
