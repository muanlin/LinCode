/**
 * LinCode Official Plugin (cli-tui) - Raw Mode 键盘输入控制器
 *
 * 接管 TTY 下的按键事件（Enter / Backspace / 左右移动 / 历史上下键 / PageUp-PageDown 滚动 / Ctrl+C），
 * 退出时安全恢复 stdin 原始模式。
 */

import { emitKeypressEvents, type Key } from "node:readline";

export interface RawInputCallbacks {
  onChange(text: string, cursor: number): void;
  onSubmit(text: string): void;
  onInterrupt(): void;
  onScroll(deltaLines: number): void;
  onClear(): void;
  isBusy(): boolean;
}

export class RawTuiInput {
  private readonly stdin: NodeJS.ReadStream;
  private readonly cb: RawInputCallbacks;
  private buffer = "";
  private cursor = 0;
  private readonly history: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";
  private active = false;
  private onKeypressHandler: ((str: string | undefined, key: Key) => void) | undefined;

  constructor(stdin: NodeJS.ReadStream, cb: RawInputCallbacks) {
    this.stdin = stdin;
    this.cb = cb;
  }

  start(): void {
    if (this.active || !this.stdin.isTTY) {
      return;
    }
    this.active = true;
    emitKeypressEvents(this.stdin);
    this.stdin.setRawMode(true);
    this.stdin.resume();

    this.onKeypressHandler = (str: string | undefined, key: Key): void => {
      this.handleKey(str, key);
    };
    this.stdin.on("keypress", this.onKeypressHandler);
  }

  stop(): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.onKeypressHandler) {
      this.stdin.off("keypress", this.onKeypressHandler);
      this.onKeypressHandler = undefined;
    }
    if (this.stdin.isTTY) {
      try {
        this.stdin.setRawMode(false);
      } catch {
        // 忽略流已销毁时的异常
      }
    }
    this.stdin.pause();
  }

  private handleKey(str: string | undefined, key: Key): void {
    if (key.ctrl && key.name === "c") {
      this.cb.onInterrupt();
      return;
    }
    if (key.name === "pageup") {
      this.cb.onScroll(6);
      return;
    }
    if (key.name === "pagedown") {
      this.cb.onScroll(-6);
      return;
    }

    // 生成期间仅允许滚动与 Ctrl+C
    if (this.cb.isBusy()) {
      return;
    }

    if (key.ctrl && key.name === "l") {
      this.cb.onClear();
      return;
    }

    if (key.name === "return" || key.name === "enter") {
      const submitted = this.buffer;
      if (submitted.trim() !== "") {
        this.history.push(submitted);
      }
      this.historyIdx = -1;
      this.draftBeforeHistory = "";
      this.buffer = "";
      this.cursor = 0;
      this.cb.onChange(this.buffer, this.cursor);
      this.cb.onSubmit(submitted);
      return;
    }

    if (key.name === "backspace") {
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        const nextBefore = before.join("");
        this.buffer = nextBefore + this.buffer.slice(this.cursor);
        this.cursor = nextBefore.length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "delete") {
      if (this.cursor < this.buffer.length) {
        const after = [...this.buffer.slice(this.cursor)];
        after.shift();
        this.buffer = this.buffer.slice(0, this.cursor) + after.join("");
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "left") {
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        this.cursor = before.join("").length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "right") {
      if (this.cursor < this.buffer.length) {
        const after = [...this.buffer.slice(this.cursor)];
        const first = after[0] ?? "";
        this.cursor += first.length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "home" || (key.ctrl && key.name === "a")) {
      this.cursor = 0;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "end" || (key.ctrl && key.name === "e")) {
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "up") {
      if (this.history.length === 0) {
        return;
      }
      if (this.historyIdx === -1) {
        this.draftBeforeHistory = this.buffer;
        this.historyIdx = this.history.length - 1;
      } else if (this.historyIdx > 0) {
        this.historyIdx -= 1;
      }
      this.buffer = this.history[this.historyIdx] ?? "";
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.name === "down") {
      if (this.historyIdx === -1) {
        return;
      }
      if (this.historyIdx < this.history.length - 1) {
        this.historyIdx += 1;
        this.buffer = this.history[this.historyIdx] ?? "";
      } else {
        this.historyIdx = -1;
        this.buffer = this.draftBeforeHistory;
      }
      this.cursor = this.buffer.length;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (!key.ctrl && !key.meta && str && str.length > 0 && str >= " ") {
      this.buffer = this.buffer.slice(0, this.cursor) + str + this.buffer.slice(this.cursor);
      this.cursor += str.length;
      this.cb.onChange(this.buffer, this.cursor);
    }
  }
}
