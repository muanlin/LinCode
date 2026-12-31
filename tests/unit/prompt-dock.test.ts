/**
 * Web 前端 PromptDock 多题交互与 shell-exec 环境提示回归测试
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
  children: FakeEl[];
  listeners: Map<string, ((ev: unknown) => void)[]>;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
  };
  append: (...nodes: FakeEl[]) => void;
  replaceChildren: (...nodes: FakeEl[]) => void;
  addEventListener: (name: string, fn: (ev: unknown) => void) => void;
  focus: () => void;
  click: () => void;
  dispatchKey: (key: string, opts?: { shiftKey?: boolean }) => void;
}

function makeFakeElement(tag: string): FakeEl {
  const listeners = new Map<string, ((ev: unknown) => void)[]>();
  const classes = new Set<string>();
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
      for (const fn of listeners.get("click") ?? []) {
        fn({ target: el, preventDefault() {}, stopPropagation() {} });
      }
    },
    dispatchKey(key, opts = {}) {
      for (const fn of listeners.get("keydown") ?? []) {
        fn({
          key,
          shiftKey: Boolean(opts.shiftKey),
          isComposing: false,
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

test("prompt-dock: 5题问卷绝不提前提交，支持上一题/下一题/Tab/校验拦截与skipValidation", async () => {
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
        questionDraft: { qIdx: number; validationMessage: string };
      };
    };
    const dockMod = (await import(dockUrl)) as {
      initQuestionDraft: (item: unknown) => void;
      renderPromptDock: () => void;
      handlePromptDockKey: (ev: { key: string; shiftKey?: boolean; preventDefault: () => void }) => boolean;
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

    // 点击 Q1 的 JSON 选项 -> 自动推进到 Q2，不提交
    const optRows1 = findAll(dockEl, (n) => n.classList.contains("dock-opt"));
    optRows1[0]!.click();
    assert.equal(state.questionDraft.qIdx, 1);
    assert.equal(submittedPayloads.length, 0);

    // 在 Q2 未选时点击「下一题」-> 前进到 Q3，绝不提前提交
    const nextBtn = findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "下一题")[0];
    assert.ok(nextBtn, "非末题按钮文案应为「下一题」");
    nextBtn.click();
    assert.equal(state.questionDraft.qIdx, 2);
    assert.equal(submittedPayloads.length, 0);

    // 点击「上一题」回到 Q2
    const prevBtn = findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "上一题")[0];
    assert.ok(prevBtn, "非首题应显示「上一题」按钮");
    prevBtn.click();
    assert.equal(state.questionDraft.qIdx, 1);

    // Tab 键前进，Shift+Tab 回退
    dockMod.handlePromptDockKey({ key: "Tab", shiftKey: false, preventDefault() {} });
    assert.equal(state.questionDraft.qIdx, 2);
    dockMod.handlePromptDockKey({ key: "Tab", shiftKey: true, preventDefault() {} });
    assert.equal(state.questionDraft.qIdx, 1);

    // 切到末题尝试在 Q2/Q3/Q4 未答时点击「提交回答」 -> 被拦截并跳转至首道未答题 Q2
    state.questionDraft.qIdx = 4;
    dockMod.renderPromptDock();
    const submitBtn = findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "提交回答")[0];
    assert.ok(submitBtn);
    submitBtn.click();
    assert.equal(submittedPayloads.length, 0, "存在未答题时不得提交");
    assert.equal(state.questionDraft.qIdx, 1, "应自动跳转到第一道未答题 Q2");
    assert.ok(state.questionDraft.validationMessage.includes("未作答"));

    // 补齐 Q2、Q3（多选）、Q4，最后在 Q5 点击「确认生成」完整提交
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // Q2 -> Q3
    assert.equal(state.questionDraft.qIdx, 2);
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // Q3 勾选 零依赖
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[1]!.click(); // Q3 勾选 离线
    findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "下一题")[0]!.click(); // Q3 -> Q4
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // Q4 -> Q5
    assert.equal(state.questionDraft.qIdx, 4);
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[0]!.click(); // Q5 提交
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, {
      answers: [["JSON"], ["报告"], ["零依赖", "离线"], ["测试通过"], ["确认生成"]]
    });

    // 跳过动作选项（skipValidation: true）可在未答完时直接结束
    submittedPayloads.length = 0;
    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    state.questionDraft.qIdx = 4;
    dockMod.renderPromptDock();
    findAll(dockEl, (n) => n.classList.contains("dock-opt"))[1]!.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, {
      answers: [[], [], [], [], ["跳过本次"]]
    });

    // 点击取消 -> answers: null
    submittedPayloads.length = 0;
    state.pendingQuestions = [q5];
    dockMod.initQuestionDraft(q5);
    dockMod.renderPromptDock();
    findAll(dockEl, (n) => n.tagName === "BUTTON" && n.textContent === "取消")[0]!.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(submittedPayloads.length, 1);
    assert.deepEqual(submittedPayloads[0]!.body, { answers: null });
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
