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
import { handleSlashCommand, listAllSlashCommands } from "../../src/plugins/cli-tui/commands.ts";
import { parseSgrMouseEvent, RawTuiInput, type SgrMouseEvent } from "../../src/plugins/cli-tui/input.ts";
import type { DialogService, ModalSpec } from "../../src/contracts/services.ts";
import { EventEmitter } from "node:events";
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
    assert.ok(buf.includes("▌ /tools"));
    assert.ok(!buf.includes("╭─"));

    // 欢迎模式下 totalH=15, startRow=4, cardTop=12, boxH=6+4=10 -> 弹窗 top=2
    // row 2=上边界留白, 3=标题(Commands), 4=标题下空行, 5=第 0 项(/help), 6=第 1 项(/tools)
    const hitItem = renderer.hitTest(8, 6);
    assert.equal(hitItem.target, "popup_item");
    if (hitItem.target === "popup_item") {
      assert.equal(hitItem.index, 1);
      assert.equal(hitItem.item.name, "/tools");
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
    assert.ok(buf.includes("▌  • * default"));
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
    assert.equal(level1.items?.length, 7);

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
});
