/**
 * Web 前端 PromptDock 逐题必答问卷交互与 shell-exec 环境提示回归测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { describeRuntimeShell, createShellExecTool } from "../../src/tools/shell-exec.ts";

interface FakeEl {
  tagName: string;
  className: string;
  textContent: string;
  type: string;
  value: string;
  placeholder: string;
  title: string;
  disabled: boolean;
  attrs: Map<string, string>;
  children: FakeEl[];
  listeners: Map<string, ((ev: unknown) => void)[]>;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
  };
  setAttribute: (name: string, val: string) => void;
  getAttribute: (name: string) => string | undefined;
  append: (...nodes: FakeEl[]) => void;
  replaceChildren: (...nodes: FakeEl[]) => void;
  addEventListener: (name: string, fn: (ev: unknown) => void) => void;
  focus: () => void;
  click: () => void;
  dispatchEvent: (name: string, ev?: Record<string, unknown>) => void;
  dispatchInput: (value: string) => void;
  dispatchKey: (key: string, opts?: { shiftKey?: boolean; isComposing?: boolean; keyCode?: number }) => void;
}

function makeFakeElement(tag: string): FakeEl {
  const listeners = new Map<string, ((ev: unknown) => void)[]>();
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const el: FakeEl = {
    tagName: tag.toUpperCase(),
    get className() {
      return [...classes].join(" ");
    },
    set className(val: string) {
      classes.clear();
      for (const c of String(val || "").split(/\s+/).filter(Boolean)) classes.add(c);
    },
    textContent: "",
    type: "",
    value: "",
    placeholder: "",
    title: "",
    disabled: false,
    attrs,
    children: [],
    listeners,
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => {
        if (force === undefined ? !classes.has(c) : force) classes.add(c);
        else classes.delete(c);
      }
    },
    setAttribute(name, val) {
      attrs.set(name, val);
    },
    getAttribute(name) {
      return attrs.get(name);
    },
    append(...nodes) {
      el.children.push(...nodes);
    },
    replaceChildren(...nodes) {
      el.children = [...nodes];
    },
    addEventListener(name, fn) {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    focus() {},
    click() {
      if (el.disabled) return;
      for (const fn of listeners.get("click") ?? []) {
        fn({ target: el, preventDefault() {}, stopPropagation() {} });
      }
    },
    dispatchEvent(name, ev = {}) {
      for (const fn of listeners.get(name) ?? []) {
        fn({ target: el, preventDefault() {}, stopPropagation() {}, ...ev });
      }
    },
    dispatchInput(value) {
      el.value = value;
      el.dispatchEvent("input");
    },
    dispatchKey(key, opts = {}) {
      for (const fn of listeners.get("keydown") ?? []) {
        fn({
          key,
          shiftKey: Boolean(opts.shiftKey),
          isComposing: Boolean(opts.isComposing),
          keyCode: opts.keyCode ?? 0,
          preventDefault() {},
          stopPropagation() {}
        });
      }
    }
  };
  return el;
}

function findAll(root: FakeEl, pred: (node: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
  if (pred(root)) out.push(root);
  for (const child of root.children) findAll(child, pred, out);
  return out;
}

function findPrimaryBtn(dockEl: FakeEl): FakeEl {
  const btn = findAll(dockEl, (n) => n.tagName === "BUTTON" && n.classList.contains("dock-primary-btn"))[0];
  assert.ok(btn, "应存在唯一主按钮 .dock-primary-btn");
  return btn;
}

test("prompt-dock: 轻量逐题必答问卷、禁用态、单/多选、中文IME、返回保留与审批不回归", async () => {
  const dockEl = makeFakeElement("div");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;
  const prevLocation = (globalThis as Record<string, unknown>)["location"];
  const prevSessionStorage = (globalThis as Record<string, unknown>)["sessionStorage"];

  const submittedPayloads: { url: string; body: unknown }[] = [];

  (globalThis as Record<string, unknown>)["document"] = {
    activeElement: null,
    getElementById: (id: string) => (id === "prompt-dock" ? dockEl : null),
    createElement: (tag: string) => makeFakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const fakeLocation = { origin: "http://127.0.0.1:3847", hash: "", pathname: "/", search: "" };
  const fakeStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  (globalThis as Record<string, unknown>)["location"] = fakeLocation;
  (globalThis as Record<string, unknown>)["sessionStorage"] = fakeStorage;
  (globalThis as Record<string, unknown>)["window"] = {
    location: fakeLocation,
    addEventListener: () => {},
    history: { replaceState: () => {} },
    localStorage: fakeStorage,
    sessionStorage: fakeStorage
  };
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    submittedPayloads.push({ url: String(url), body: rawBody });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  }) as typeof fetch;

  try {
    const stateUrl = new URL("../../src/web/public/state.js", import.meta.url).href;
    const dockUrl = new URL("../../src/web/public/prompt-dock.js", import.meta.url).href;
    const stateMod = (await import(stateUrl)) as {
      state: {
        authToken: string;
        pendingApprovals: unknown[];
        pendingQuestions: unknown[];
        modal: unknown;
        imeComposing: boolean;
        approvalTicker: ReturnType<typeof setInterval> | null;
        questionDraft: { qIdx: number } | null;
      };
    };
    const dockMod = (await import(dockUrl)) as {
      initQuestionDraft: (item: unknown) => void;
      renderPromptDock: () => void;
      handlePromptDockKey: (ev: {
        key: string;
        shiftKey?: boolean;
        isComposing?: boolean;
        keyCode?: number;
        preventDefault: () => void;
      }) => boolean;
    };
    const { state } = stateMod;
    state.authToken = "test-token";
    state.pendingApprovals = [];
    state.modal = null;
    state.imeComposing = false;

    const q5 = {
      questionId: "q-five",
      questions: [
        { header: "输入", question: "Q1?", multiple: false, options: [{ label: "JSON" }, { label: "CSV" }] },
        { header: "输出", question: "Q2?", multiple: false, options: [{ label: "报告" }, { label: "表格" }] },
        { header: "约束", question: "Q3?", multiple: true, options: [{ label: "零依赖" }, { label: "离线" }] },
        { header: "验收", question: "Q4?", multiple: false, options: [{ label: "测试通过" }] },
        {
          header: "执行方式",
          question: "Q5?",
          multiple: false,
          allowCustom: false,
          options: [
            { label: "确认生成" },
            { label: "跳过本次", skipValidation: true }
          ]
        }
      ]
    };

    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    dockMod.renderPromptDock();

    // 1. 轻量化结构：无页签、无底部统计/校验横幅、首题无返回箭头、右上角有 ×
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-tabs") || n.classList.contains("dock-tab")).length, 0);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-footer-note")).length, 0);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-validation-banner")).length, 0);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-back-btn")).length, 0);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-close-btn")).length, 1);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-progress"))[0]?.textContent, "1/5");
    assert.equal(findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "取消").length, 0);
    assert.equal(findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "上一题").length, 0);

    // 2. 未回答时禁用主按钮，点击及所有导航键均不得跳过或循环
    let primaryBtn = findPrimaryBtn(dockEl);
    assert.equal(primaryBtn.textContent, "下一题");
    assert.equal(primaryBtn.disabled, true);
    primaryBtn.click();
    assert.equal(state.questionDraft?.qIdx, 0);
    dockMod.handlePromptDockKey({ key: "Enter", preventDefault() {} });
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(dockMod.handlePromptDockKey({ key: "Tab", shiftKey: false, preventDefault() {} }), true);
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(dockMod.handlePromptDockKey({ key: "Tab", shiftKey: true, preventDefault() {} }), true);
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(dockMod.handlePromptDockKey({ key: "ArrowRight", preventDefault() {} }), true);
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(dockMod.handlePromptDockKey({ key: "ArrowLeft", preventDefault() {} }), true);
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(submittedPayloads.length, 0);

    // 3. 单选点击自动推进至 Q2；返回箭头保留 Q1 选中态且可修改或键盘推进
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click();
    assert.equal(state.questionDraft?.qIdx, 1, "单选点击非末题普通选项应自动推进至下一题");
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-progress"))[0]?.textContent, "2/5");
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-back-btn")).length, 1);

    findAll(dockEl, (n) => n.classList.contains("dock-back-btn"))[0]!.click();
    assert.equal(state.questionDraft?.qIdx, 0);
    assert.equal(findPrimaryBtn(dockEl).disabled, false);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-opt") && n.classList.contains("active")).length, 1);
    // 键盘数字键 "1" 在非末题单选上同样自动推进
    assert.equal(dockMod.handlePromptDockKey({ key: "1", preventDefault() {} }), true);
    assert.equal(state.questionDraft?.qIdx, 1, "数字键单选应自动推进至 Q2");

    // 4. Q2 切换至自定义输入：空白禁用、中文 IME 组字期间不误触发 Enter/Esc、上屏后立即可推进
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[2]!.click(); // 自定义输入
    primaryBtn = findPrimaryBtn(dockEl);
    assert.equal(primaryBtn.disabled, true);
    const customInput = findAll(dockEl, (n) => n.classList.contains("dock-custom-input"))[0];
    assert.ok(customInput, "应渲染自定义输入框");
    customInput.dispatchInput("   ");
    assert.equal(primaryBtn.disabled, true, "纯空格不得启用下一题");
    customInput.dispatchKey("Enter");
    assert.equal(state.questionDraft?.qIdx, 1);

    customInput.dispatchEvent("compositionstart");
    customInput.dispatchInput("仅使用标准库");
    customInput.dispatchKey("Enter", { isComposing: true, keyCode: 229 });
    assert.equal(state.questionDraft?.qIdx, 1, "IME 组字期间 Enter 不得推进");
    customInput.dispatchKey("Escape", { isComposing: true });
    assert.equal(submittedPayloads.length, 0, "IME 组字期间 Esc 不得取消");
    customInput.dispatchEvent("compositionend");
    assert.equal(primaryBtn.disabled, false, "IME 结束且内容非空应立即启用下一题");
    customInput.dispatchKey("Enter");
    assert.equal(state.questionDraft?.qIdx, 2);

    // 5. Q3 多选：勾选启用，全部取消后再次禁用并阻止前进
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // 勾选 零依赖
    assert.equal(findPrimaryBtn(dockEl).disabled, false);
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // 取消 零依赖
    assert.equal(findPrimaryBtn(dockEl).disabled, true);
    dockMod.handlePromptDockKey({ key: "Tab", shiftKey: false, preventDefault() {} });
    assert.equal(state.questionDraft?.qIdx, 2, "多选取消全部后不得前进");
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // 勾选 零依赖
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[1]!.click(); // 勾选 离线

    // 6. 返回箭头保留前题答案（含自定义文本），再前进到 Q3
    findAll(dockEl, (n) => n.classList.contains("dock-back-btn"))[0]!.click();
    assert.equal(state.questionDraft?.qIdx, 1);
    assert.ok(
      findAll(dockEl, (n) => n.classList.contains("dock-opt-desc")).some((n) => n.textContent === "仅使用标准库"),
      "返回后应保留并展示自定义输入内容"
    );
    assert.equal(findPrimaryBtn(dockEl).disabled, false);
    dockMod.handlePromptDockKey({ key: "ArrowRight", preventDefault() {} });
    assert.equal(state.questionDraft?.qIdx, 2);
    assert.equal(findAll(dockEl, (n) => n.classList.contains("dock-opt") && n.classList.contains("active")).length, 2);

    // 7. 完成 Q3 -> Q4（单选自动推进到 Q5）并在末题点击「提交」
    dockMod.handlePromptDockKey({ key: "Enter", preventDefault() {} }); // Q3 -> Q4
    assert.equal(state.questionDraft?.qIdx, 3);
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // 选中 测试通过 并自动进入 Q5
    assert.equal(state.questionDraft?.qIdx, 4, "Q4 单选应自动推进至末题 Q5");
    primaryBtn = findPrimaryBtn(dockEl);
    assert.equal(primaryBtn.textContent, "提交");
    assert.equal(primaryBtn.disabled, true);
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // 选中 确认生成
    assert.equal(submittedPayloads.length, 0, "末题点击选项不应自动提交");
    primaryBtn = findPrimaryBtn(dockEl);
    assert.equal(primaryBtn.disabled, false);
    primaryBtn.click();
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, {
      answers: [["JSON"], ["仅使用标准库"], ["零依赖", "离线"], ["测试通过"], ["确认生成"]]
    });

    // 8. 特殊选项 skipValidation: true：选中后不自动提交，点击「提交」才结束
    submittedPayloads.length = 0;
    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    state.questionDraft!.qIdx = 4;
    dockMod.renderPromptDock();
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[1]!.click();
    assert.equal(submittedPayloads.length, 0);
    findPrimaryBtn(dockEl).click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, {
      answers: [[], [], [], [], ["跳过本次"]]
    });

    // 9. 右上角 × 取消 -> answers: null
    submittedPayloads.length = 0;
    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    dockMod.renderPromptDock();
    findAll(dockEl, (n) => n.classList.contains("dock-close-btn"))[0]!.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, { answers: null });

    // 10. Esc 取消 -> answers: null
    submittedPayloads.length = 0;
    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    dockMod.renderPromptDock();
    assert.equal(dockMod.handlePromptDockKey({ key: "Escape", preventDefault() {} }), true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, { answers: null });

    // 11. 审批面板不受提问改动影响
    submittedPayloads.length = 0;
    state.pendingQuestions = [];
    state.questionDraft = null;
    state.pendingApprovals = [
      {
        approvalId: "app-1",
        toolName: "run_command",
        targetScope: "echo hi",
        summary: "测试命令",
        kind: "command"
      }
    ];
    dockMod.renderPromptDock();
    const allowBtn = findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "允许一次")[0];
    assert.ok(allowBtn, "审批面板应保留「允许一次」按钮");
    assert.ok(findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "拒绝")[0]);
    allowBtn.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.match(submittedPayloads[0]!.url, /\/api\/approvals\/app-1\/decision$/);
    assert.deepEqual(submittedPayloads[0]!.body, { approved: true, scope: "once" });
    if (state.approvalTicker) clearInterval(state.approvalTicker);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
    (globalThis as Record<string, unknown>)["location"] = prevLocation;
    (globalThis as Record<string, unknown>)["sessionStorage"] = prevSessionStorage;
  }
});

test("shell-exec: 准确告知 Windows cmd.exe 环境与 POSIX /bin/sh 环境", () => {
  const win = describeRuntimeShell("win32", { ComSpec: "C:\\Windows\\System32\\cmd.exe" });
  assert.equal(win.isWindowsCmd, true);
  assert.match(win.toolHint, /cmd\.exe/);
  assert.match(win.toolHint, /非 bash\/PowerShell/);
  assert.match(win.toolHint, /勿用 ls/);
  assert.match(win.promptHint, /list_files/);

  const posix = describeRuntimeShell("linux", { SHELL: "/bin/sh" });
  assert.equal(posix.isWindowsCmd, false);
  assert.match(posix.toolHint, /\/bin\/sh/);

  const tool = createShellExecTool({ rootDir: process.cwd(), platform: "win32" });
  assert.match(tool.description, /cmd\.exe/);
  assert.match(String((tool.parameters.properties["command"] as { description?: string }).description), /勿用 ls/);
});
