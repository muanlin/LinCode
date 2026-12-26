/**
 * LinCode Official Plugin (cli-tui) - Raw Mode 键盘输入控制器
 *
 * 接管 TTY 下的按键事件（Enter / Backspace / 左右移动 / 历史上下键 / PageUp-PageDown 滚动 / Ctrl+C），
 * 退出时安全恢复 stdin 原始模式。
 */

import { emitKeypressEvents, type Key } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { PassThrough } from "node:stream";

export interface SgrMouseEvent {
  kind: "press" | "release" | "drag" | "wheel";
  button: "left" | "middle" | "right" | "wheelUp" | "wheelDown";
  x: number;
  y: number;
}

export interface InputSelectionRange {
  start: number;
  end: number;
}

const SGR_MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const SGR_MOUSE_GLOBAL_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PARTIAL_SGR_SUFFIX_RE = /\x1b(?:\[(?:<[\d;]*|2(?:00?)?)?)?$/;

/**
 * 解析终端 SGR (1006) 鼠标事件序列，如 `\x1b[<0;12;20M` 或 `\x1b[<64;10;15M`。
 */
export function parseSgrMouseEvent(sequence: string): SgrMouseEvent | undefined {
  const match = SGR_MOUSE_RE.exec(sequence);
  if (!match) {
    return undefined;
  }
  const code = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  const suffix = match[4];

  if ((code & 64) !== 0) {
    return {
      kind: "wheel",
      button: (code & 1) === 0 ? "wheelUp" : "wheelDown",
      x,
      y
    };
  }

  // 移动事件 (bit 32)：忽略无按键的悬停移动 (baseButton === 3)，保留按住拖拽事件
  const baseButton = code & 0b11;
  if ((code & 32) !== 0) {
    if (baseButton === 3) {
      return undefined;
    }
    const button: SgrMouseEvent["button"] =
      baseButton === 0 ? "left" : baseButton === 1 ? "middle" : "right";
    return {
      kind: "drag",
      button,
      x,
      y
    };
  }

  const button: SgrMouseEvent["button"] =
    baseButton === 0 ? "left" : baseButton === 1 ? "middle" : "right";
  return {
    kind: suffix === "M" ? "press" : "release",
    button,
    x,
    y
  };
}

export interface RawInputCallbacks {
  onChange(text: string, cursor: number, selection?: InputSelectionRange): void;
  onSubmit(text: string): void;
  onSteer?(text: string): void;
  onInterrupt(): void;
  onCopySelection?(text: string): void;
  onCopyTranscriptSelection?(): boolean;
  onClearTranscriptSelection?(): boolean;
  onScroll(deltaLines: number): void;
  onClear(): void;
  isBusy(): boolean;
  isPopupOpen?(): boolean;
  onPopupNavigate?(delta: number): void;
  onPopupConfirm?(mode: "tab" | "enter"): boolean;
  onPopupDismiss?(): void;
  isModalOpen?(): boolean;
  onModalKey?(str: string | undefined, key: Key): void;
  onModalPaste?(text: string): void;
  onPasteShortcut?(): void;
  onPasteText?(text: string): boolean;
  onBackspaceEmpty?(): boolean;
  isPermPopupOpen?(): boolean;
  onPermPopupKey?(str: string | undefined, key: Key): void;
  isPromptDockOpen?(): boolean;
  onPromptDockKey?(str: string | undefined, key: Key): void;
  onMouse?(event: SgrMouseEvent): void;
  onModeToggle?(): void;
  onToggleToolOutputs?(): void;
  onToggleToolGroups?(): void;
  onToggleSidebar?(): void;
  onOpenDiffViewer?(): void;
  onOpenShortcuts?(): void;
  onOpenPermissionPicker?(): void;
  onCyclePermission?(): void;
}

export class RawTuiInput {
  private readonly stdin: NodeJS.ReadStream;
  private readonly cb: RawInputCallbacks;
  private buffer = "";
  private multiline = false;
  private cursor = 0;
  private selectionAnchor: number | undefined;
  private readonly history: string[] = [];
  private historyIdx = -1;
  private draftBeforeHistory = "";
  private active = false;
  private keyStream: PassThrough | undefined;
  private paste: string | undefined;
  private pendingEsc = "";
  private escFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private onDataHandler: ((chunk: Buffer | string) => void) | undefined;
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

    // 只从过滤后的流接收 keypress。stdin 可能残留 readline 的解码器（例如工作区信任提示），
    // 再监听它会重复输入按键，并把未经处理的 SGR 鼠标序列拆成文本。
    const keyStream = new PassThrough();
    this.keyStream = keyStream;
    emitKeypressEvents(keyStream, { escapeCodeTimeout: 15 } as never);

    this.stdin.setRawMode(true);

    this.onKeypressHandler = (str: string | undefined, key: Key): void => {
      this.handleKey(str, key);
    };
    keyStream.on("keypress", this.onKeypressHandler);

    const decoder = new StringDecoder("utf8");
    this.onDataHandler = (chunk: Buffer | string): void => {
      this.handleRawData(typeof chunk === "string" ? chunk : decoder.write(chunk));
    };
    this.stdin.on("data", this.onDataHandler);
    this.stdin.resume();
  }

  stop(): void {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.escFlushTimer !== undefined) {
      clearTimeout(this.escFlushTimer);
      this.escFlushTimer = undefined;
    }
    this.pendingEsc = "";
    this.paste = undefined;
    this.multiline = false;
    if (this.onDataHandler) {
      this.stdin.off("data", this.onDataHandler);
      this.onDataHandler = undefined;
    }
    if (this.onKeypressHandler) {
      this.keyStream?.off("keypress", this.onKeypressHandler);
      this.onKeypressHandler = undefined;
    }
    this.keyStream?.end();
    this.keyStream = undefined;
    if (this.stdin.isTTY) {
      try {
        this.stdin.setRawMode(false);
      } catch {
        // 忽略流已销毁时的异常
      }
    }
    this.stdin.pause();
  }

  get isMultiline(): boolean {
    return this.multiline;
  }

  private dispatchMouse(mouse: SgrMouseEvent): void {
    if (this.cb.onMouse) {
      this.cb.onMouse(mouse);
    } else if (mouse.button === "wheelUp") {
      this.cb.onScroll(3);
    } else if (mouse.button === "wheelDown") {
      this.cb.onScroll(-3);
    }
  }

  private handleRawData(raw: string): void {
    if (!this.keyStream) {
      return;
    }
    if (this.escFlushTimer !== undefined) {
      clearTimeout(this.escFlushTimer);
      this.escFlushTimer = undefined;
    }

    let combined = this.pendingEsc + raw;
    this.pendingEsc = "";
    // 粘贴内容不交给 readline，避免换行、鼠标序列或快捷键触发操作。
    while (combined.length) {
      if (this.paste !== undefined) {
        const end = combined.indexOf(PASTE_END);
        if (end < 0) {
          let keep = Math.min(combined.length, PASTE_END.length - 1);
          while (keep && !combined.endsWith(PASTE_END.slice(0, keep))) keep--;
          this.paste += combined.slice(0, combined.length - keep);
          this.pendingEsc = combined.slice(combined.length - keep);
          return;
        }
        this.insertPaste(this.paste + combined.slice(0, end));
        this.paste = undefined;
        combined = combined.slice(end + PASTE_END.length);
        continue;
      }
      const start = combined.indexOf(PASTE_START);
      if (start < 0) {
        // 没有粘贴标记的终端，仅识别同一批内含多行正文的输入。
        if (!combined.includes("\x1b") && (/[^\r\n][\r\n]+[^\r\n]/.test(combined) ||
            (this.multiline && combined.length > 1 && !/[\x00-\x08\x0b-\x0c\x0e-\x1f]/.test(combined)))) {
          this.insertPaste(combined);
        } else {
          this.handleKeys(combined);
        }
        return;
      }
      if (start > 0) this.handleKeys(combined.slice(0, start));
      this.paste = "";
      combined = combined.slice(start + PASTE_START.length);
    }
  }

  private insertPaste(value: string): void {
    if (this.cb.isModalOpen?.()) {
      const text = value.replace(/[\r\n]+/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
      if (text) this.cb.onModalPaste?.(text);
      return;
    }
    if (this.cb.isBusy() || this.cb.isPromptDockOpen?.() || this.cb.isPermPopupOpen?.()) return;
    const text = value.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    if (!text) return;
    if (this.cb.onPasteText?.(text)) {
      return;
    }
    this.insert(text);
  }

  insertText(text: string): void {
    const cleaned = text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    if (cleaned) {
      this.insert(cleaned);
    }
  }

  private insert(text: string): void {
    const sel = this.getSelection();
    if (sel) {
      this.selectionAnchor = undefined;
      this.setText(this.buffer.slice(0, sel.start) + text + this.buffer.slice(sel.end), sel.start + text.length);
      return;
    }
    this.setText(this.buffer.slice(0, this.cursor) + text + this.buffer.slice(this.cursor), this.cursor + text.length);
  }

  private handleKeys(combined: string): void {
    if (!this.keyStream) return;

    let cursor = 0;
    SGR_MOUSE_GLOBAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SGR_MOUSE_GLOBAL_RE.exec(combined)) !== null) {
      if (match.index > cursor) {
        this.keyStream.write(combined.slice(cursor, match.index));
      }
      const parsed = parseSgrMouseEvent(match[0]);
      if (parsed) {
        this.dispatchMouse(parsed);
      }
      cursor = match.index + match[0].length;
    }

    let rest = combined.slice(cursor);
    const partial = PARTIAL_SGR_SUFFIX_RE.exec(rest);
    if (partial) {
      this.pendingEsc = partial[0];
      rest = rest.slice(0, rest.length - partial[0].length);
      this.escFlushTimer = setTimeout(() => {
        this.escFlushTimer = undefined;
        if (this.pendingEsc && this.keyStream && this.active) {
          const flushSeq = this.pendingEsc;
          this.pendingEsc = "";
          this.keyStream.write(flushSeq);
        }
      }, 8);
    }

    if (rest.length > 0) {
      this.keyStream.write(rest);
    }
  }

  getSelection(): InputSelectionRange | undefined {
    if (this.selectionAnchor === undefined || this.selectionAnchor === this.cursor) {
      return undefined;
    }
    return {
      start: Math.min(this.selectionAnchor, this.cursor),
      end: Math.max(this.selectionAnchor, this.cursor)
    };
  }

  getSelectedText(): string {
    const sel = this.getSelection();
    return sel ? this.buffer.slice(sel.start, sel.end) : "";
  }

  setSelection(anchor: number, focus: number): void {
    const clampedAnchor = Math.max(0, Math.min(this.buffer.length, anchor));
    const clampedFocus = Math.max(0, Math.min(this.buffer.length, focus));
    this.selectionAnchor = clampedAnchor === clampedFocus ? undefined : clampedAnchor;
    this.cursor = clampedFocus;
    this.cb.onChange(this.buffer, this.cursor, this.getSelection());
  }

  clearSelection(): void {
    if (this.selectionAnchor !== undefined) {
      this.selectionAnchor = undefined;
      this.cb.onChange(this.buffer, this.cursor, undefined);
    }
  }

  deleteSelectedText(): boolean {
    const sel = this.getSelection();
    if (!sel) {
      return false;
    }
    this.selectionAnchor = undefined;
    this.buffer = this.buffer.slice(0, sel.start) + this.buffer.slice(sel.end);
    this.cursor = sel.start;
    this.cb.onChange(this.buffer, this.cursor, undefined);
    return true;
  }

  setText(text: string, cursor?: number): void {
    this.buffer = text;
    this.selectionAnchor = undefined;
    this.cursor = cursor !== undefined ? Math.max(0, Math.min(text.length, cursor)) : text.length;
    this.cb.onChange(this.buffer, this.cursor, undefined);
  }

  setCursor(cursor: number): void {
    this.selectionAnchor = undefined;
    this.cursor = Math.max(0, Math.min(this.buffer.length, cursor));
    this.cb.onChange(this.buffer, this.cursor, undefined);
  }

  private moveLine(delta: -1 | 1): boolean {
    const before = this.buffer.slice(0, this.cursor);
    const start = before.lastIndexOf("\n") + 1;
    const end = this.buffer.indexOf("\n", this.cursor);
    if (delta < 0 ? start === 0 : end < 0) return false;
    const next = delta < 0 ? before.slice(0, start - 1).lastIndexOf("\n") + 1 : end + 1;
    const line = this.buffer.slice(next).split("\n", 1)[0] ?? "";
    const column = [...before.slice(start)].length;
    this.setCursor(next + [...line].slice(0, column).join("").length);
    return true;
  }

  private handleKey(str: string | undefined, key: Key): void {
    if (key.ctrl && key.name === "c") {
      const selectedInput = this.getSelectedText();
      if (selectedInput.length > 0 && !this.cb.isModalOpen?.()) {
        this.cb.onCopySelection?.(selectedInput);
        this.clearSelection();
        return;
      }
      if (!this.cb.isModalOpen?.()) {
        this.cb.onCopyTranscriptSelection?.();
      }
      return;
    }

    if (key.ctrl && key.name === "x" && !this.cb.isBusy() && !this.cb.isModalOpen?.()) {
      const selectedInput = this.getSelectedText();
      if (selectedInput.length > 0) {
        this.cb.onCopySelection?.(selectedInput);
        this.deleteSelectedText();
      }
      return;
    }

    if (this.cb.isModalOpen?.()) {
      this.cb.onModalKey?.(str, key);
      return;
    }

    if (this.cb.isPromptDockOpen?.()) {
      this.cb.onPromptDockKey?.(str, key);
      return;
    }

    if (this.cb.isPermPopupOpen?.()) {
      this.cb.onPermPopupKey?.(str, key);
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

    // 生成期间允许滚动、Esc 中断、Ctrl+O/E/B、Tab 切换模式；若启用 onSteer 则支持输入并回车排队纠偏
    if (this.cb.isBusy()) {
      if (key.name === "escape") {
        this.cb.onInterrupt();
      } else if (key.name === "tab") {
        this.cb.onModeToggle?.();
      } else if (key.ctrl && key.name === "o") {
        this.cb.onToggleToolOutputs?.();
      } else if (key.ctrl && key.name === "e") {
        this.cb.onToggleToolGroups?.();
      } else if (key.ctrl && key.name === "b") {
        this.cb.onToggleSidebar?.();
      } else if (
        this.cb.onSteer &&
        !this.cb.isPromptDockOpen?.() &&
        !this.cb.isPermPopupOpen?.() &&
        !this.cb.isModalOpen?.()
      ) {
        if (key.name === "return" || key.name === "enter") {
          if (this.buffer.trim().length > 0) {
            const line = this.buffer;
            this.buffer = "";
            this.cursor = 0;
            this.selectionAnchor = undefined;
            this.cb.onChange("", 0);
            this.cb.onSteer(line);
          }
        } else if (key.name === "backspace") {
          if (this.cursor > 0) {
            this.buffer = this.buffer.slice(0, this.cursor - 1) + this.buffer.slice(this.cursor);
            this.cursor -= 1;
            this.cb.onChange(this.buffer, this.cursor);
          }
        } else if (key.name === "delete") {
          if (this.cursor < this.buffer.length) {
            this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1);
            this.cb.onChange(this.buffer, this.cursor);
          }
        } else if (key.name === "left") {
          if (this.cursor > 0) {
            this.cursor -= 1;
            this.cb.onChange(this.buffer, this.cursor);
          }
        } else if (key.name === "right") {
          if (this.cursor < this.buffer.length) {
            this.cursor += 1;
            this.cb.onChange(this.buffer, this.cursor);
          }
        } else if (!key.ctrl && !key.meta && str && str >= " ") {
          this.insertText(str);
        }
      }
      return;
    }

    if ((key.ctrl || key.meta) && key.name === "v") {
      this.cb.onPasteShortcut?.();
      return;
    }

    if (key.ctrl && key.name === "l") {
      this.cb.onClear();
      return;
    }

    if (key.ctrl && key.name === "o") {
      this.cb.onToggleToolOutputs?.();
      return;
    }

    if (key.ctrl && key.name === "e") {
      this.cb.onToggleToolGroups?.();
      return;
    }

    if (key.ctrl && key.name === "b") {
      this.cb.onToggleSidebar?.();
      return;
    }

    if (key.ctrl && key.name === "g") {
      this.cb.onOpenDiffViewer?.();
      return;
    }

    if (key.name === "f1" || (key.ctrl && key.name === "k")) {
      this.cb.onOpenShortcuts?.();
      return;
    }

    if (key.ctrl && key.name === "p") {
      this.cb.onOpenPermissionPicker?.();
      return;
    }

    if (key.shift && key.name === "tab") {
      this.cb.onCyclePermission?.();
      return;
    }

    if (key.name === "escape") {
      if (this.selectionAnchor !== undefined) {
        this.clearSelection();
        return;
      }
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupDismiss?.();
        return;
      }
      if (this.cb.onClearTranscriptSelection?.()) {
        return;
      }
      this.cb.onInterrupt();
      return;
    }

    if (key.name === "tab" && this.multiline && !key.shift) {
      this.insert("\t");
      return;
    }

    if (key.name === "tab") {
      if (this.cb.isPopupOpen?.() && this.cb.onPopupConfirm?.("tab")) {
        return;
      }
      this.cb.onModeToggle?.();
      return;
    }

    if (key.ctrl && key.name === "n") {
      this.multiline = !this.multiline;
      this.cb.onChange(this.buffer, this.cursor);
      return;
    }

    if (key.sequence === "\n" || (key.ctrl && key.name === "j") ||
        ((this.multiline || key.shift || key.meta) && (key.name === "return" || key.name === "enter"))) {
      this.insert("\n");
      return;
    }

    if (key.name === "return" || key.name === "enter") {
      if (this.cb.isPopupOpen?.() && this.cb.onPopupConfirm?.("enter")) {
        return;
      }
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
      if (this.deleteSelectedText()) {
        return;
      }
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        const nextBefore = before.join("");
        this.buffer = nextBefore + this.buffer.slice(this.cursor);
        this.cursor = nextBefore.length;
        this.cb.onChange(this.buffer, this.cursor);
      } else if (this.buffer.length === 0) {
        this.cb.onBackspaceEmpty?.();
      }
      return;
    }

    if (key.name === "delete") {
      if (this.deleteSelectedText()) {
        return;
      }
      if (this.cursor < this.buffer.length) {
        const after = [...this.buffer.slice(this.cursor)];
        after.shift();
        this.buffer = this.buffer.slice(0, this.cursor) + after.join("");
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "left") {
      if (key.shift) {
        const anchor = this.selectionAnchor ?? this.cursor;
        if (this.cursor > 0) {
          const before = [...this.buffer.slice(0, this.cursor)];
          before.pop();
          this.setSelection(anchor, before.join("").length);
        }
        return;
      }
      const sel = this.getSelection();
      if (sel) {
        this.setCursor(sel.start);
        return;
      }
      if (this.cursor > 0) {
        const before = [...this.buffer.slice(0, this.cursor)];
        before.pop();
        this.cursor = before.join("").length;
        this.cb.onChange(this.buffer, this.cursor);
      }
      return;
    }

    if (key.name === "right") {
      if (key.shift) {
        const anchor = this.selectionAnchor ?? this.cursor;
        if (this.cursor < this.buffer.length) {
          const after = [...this.buffer.slice(this.cursor)];
          const first = after[0] ?? "";
          this.setSelection(anchor, this.cursor + first.length);
        }
        return;
      }
      const sel = this.getSelection();
      if (sel) {
        this.setCursor(sel.end);
        return;
      }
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
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupNavigate?.(-1);
        return;
      }
      if (this.moveLine(-1)) return;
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
      if (this.cb.isPopupOpen?.()) {
        this.cb.onPopupNavigate?.(1);
        return;
      }
      if (this.moveLine(1)) return;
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
      this.insert(str);
    }
  }
}
