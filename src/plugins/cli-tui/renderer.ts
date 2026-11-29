/**
 * LinCode Official Plugin (cli-tui) - 全屏独立交互终端渲染器
 *
 * 参考 OpenCode CLI 与 Claude Code CLI 的终端界面架构：
 * - TTY 模式下进入备用屏幕缓冲区 (Alternate Screen Buffer)，拥有独立全屏视口
 * - 顶部状态栏 + 中部可滚动对话流 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell / 终端现场
 * - 非 TTY 模式下自动降级为线性输出，保证测试与管道场景可用
 */

import type { ChatMessage, ModelUsage } from "../../contracts/model.ts";
import type {
  DialogActionButton,
  DialogOption,
  RuntimeMode
} from "../../contracts/services.ts";
import { APP_VERSION } from "../../version.ts";
import {
  ANSI_CLEAR_SCREEN,
  ANSI_DISABLE_MOUSE,
  ANSI_ENABLE_MOUSE,
  ANSI_ENTER_ALT_SCREEN,
  ANSI_EXIT_ALT_SCREEN,
  ANSI_HIDE_CURSOR,
  ANSI_SHOW_CURSOR,
  BG_PANEL_CODE,
  BUILD_THEME_COLOR,
  PLAN_THEME_COLOR,
  createAnsiStyle,
  displayWidth,
  moveTo,
  padDisplayEnd,
  setTerminalTitle,
  wrapDisplayLines,
  type AnsiStyle
} from "./ansi.ts";
import type { SlashCommandItem } from "./commands.ts";

export interface TuiOutput {
  readonly isTTY: boolean;
  readonly columns: number;
  readonly rows?: number | undefined;
  write(text: string): void;
}

export interface BannerInfo {
  modelName: string;
  cwd: string;
  toolNames: readonly string[];
  sessionCount: number;
  mode?: RuntimeMode | undefined;
}

const KNOWN_MODEL_TOKENS: Record<string, string> = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  glm: "GLM"
};

/**
 * 将 `XfyunSpark:spark-x2.6-4b` 等原始模型标识简化为易读展示名称，例如 `Spark X2.6 4b`。
 */
export function formatModelDisplayName(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return "LinCode";
  }
  const colonIdx = trimmed.indexOf(":");
  const core = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  if (core.length === 0) {
    return trimmed;
  }
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const lower = part.toLowerCase();
      if (KNOWN_MODEL_TOKENS[lower]) {
        return KNOWN_MODEL_TOKENS[lower];
      }
      if (/^\d/.test(part)) {
        return part;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export interface TurnSummary {
  status: "completed" | "budget_exhausted" | "cancelled";
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
  mode?: RuntimeMode | undefined;
}

export interface ModalRenderState {
  title: string;
  subtitle?: string | undefined;
  searchable?: boolean | undefined;
  canGoBack?: boolean | undefined;
  query: string;
  items: readonly DialogOption[];
  selectedIndex: number;
  scrollOffset: number;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
}

export type HitTestResult =
  | { target: "modal_back" }
  | { target: "modal_close" }
  | { target: "modal_action"; key: string }
  | { target: "modal_item"; index: number; item: DialogOption }
  | { target: "modal_box" }
  | { target: "popup_item"; index: number; item: SlashCommandItem }
  | { target: "popup_box" }
  | { target: "input"; cursorIndex: number }
  | { target: "outside" };

interface ModalActionHitbox {
  key: string;
  left: number;
  right: number;
  row: number;
}

interface ModalHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  backLeft?: number | undefined;
  backRight?: number | undefined;
  closeLeft: number;
  closeRight: number;
  closeRow: number;
  itemStartRow: number;
  startIdx: number;
  visibleItems: readonly DialogOption[];
  actions: readonly ModalActionHitbox[];
}

interface PopupHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  itemStartRow: number;
  startIdx: number;
  visibleItems: readonly SlashCommandItem[];
}

interface InputHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  textStartCol: number;
}

type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "thinking"; step: number }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; callId: string; name: string; argsPreview: string; status: "running" | "ok" | "error"; resultPreview?: string | undefined; elapsedMs?: number | undefined }
  | { kind: "turn_summary"; summary: TurnSummary; elapsedSec: string }
  | { kind: "info"; text: string }
  | { kind: "warning"; text: string }
  | { kind: "error"; text: string }
  | { kind: "raw"; text: string };

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const BG_MODAL_SURFACE = "\x1b[48;5;234m";
const BG_MODAL_SELECTED = "\x1b[48;2;38;51;71m";

export class TuiRenderer {
  private readonly out: TuiOutput;
  readonly style: AnsiStyle;
  private altScreenActive = false;
  private bannerInfo: BannerInfo | undefined;
  private sessionTitle = "";
  private readonly entries: TranscriptEntry[] = [];
  private scrollOffset = 0; // 0 = 紧贴底部；>0 = 向上滚动的行数
  private inputText = "";
  private inputCursor = 0; // 字符索引 (code units)
  private isBusy = false;
  private busyLabel = "";
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private spinnerFrame = 0;
  private turnStartMs = 0;
  private thinkingStartMs = 0;
  private currentStep = 0;
  private hasStreamedTextInSegment = false;
  private readonly toolStarts = new Map<string, number>();
  private lastTokens = 0;
  private popupItems: readonly SlashCommandItem[] = [];
  private popupSelectedIdx = 0;
  private popupScrollOffset = 0;
  private lastPopupHitbox: PopupHitbox | undefined;
  private lastInputHitbox: InputHitbox | undefined;
  private modalState: ModalRenderState | undefined;
  private lastModalHitbox: ModalHitbox | undefined;
  private modalMaxScroll = 0;
  private modalBodyRows = 8;

  constructor(out: TuiOutput, useColor?: boolean) {
    this.out = out;
    const colorEnabled = useColor ?? (out.isTTY && process.env["NO_COLOR"] === undefined);
    this.style = createAnsiStyle(colorEnabled);
  }

  private getCols(): number {
    return Math.max(48, this.out.columns || 80);
  }

  private getRows(): number {
    return Math.max(16, this.out.rows ?? 24);
  }

  enterAltScreen(): void {
    if (!this.out.isTTY || this.altScreenActive) {
      return;
    }
    this.altScreenActive = true;
    this.out.write(ANSI_ENTER_ALT_SCREEN + ANSI_ENABLE_MOUSE + setTerminalTitle("LinCode"));
  }

  exitAltScreen(): void {
    this.stopSpinner();
    if (!this.altScreenActive) {
      return;
    }
    this.altScreenActive = false;
    this.out.write(ANSI_DISABLE_MOUSE + ANSI_SHOW_CURSOR + setTerminalTitle("") + ANSI_EXIT_ALT_SCREEN);
  }

  renderBanner(info: BannerInfo): void {
    this.bannerInfo = info;
    if (!this.out.isTTY) {
      this.writeBoxBanner(info);
      return;
    }
    this.renderViewport();
  }

  setMode(mode: RuntimeMode): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, mode };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  private isBuildMode(): boolean {
    return this.bannerInfo?.mode === "build";
  }

  private themeBarCode(): string {
    return this.isBuildMode() ? BUILD_THEME_COLOR : PLAN_THEME_COLOR;
  }

  private themeText(text: string): string {
    return this.isBuildMode() ? this.style.purple(text) : this.style.blue(text);
  }

  setInputState(text: string, cursor: number): void {
    this.inputText = text;
    this.inputCursor = Math.max(0, Math.min(text.length, cursor));
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setPopupState(items: readonly SlashCommandItem[], selectedIdx: number): void {
    this.popupItems = items;
    if (items.length === 0) {
      this.popupSelectedIdx = 0;
      this.popupScrollOffset = 0;
      this.lastPopupHitbox = undefined;
    } else {
      const clamped = ((selectedIdx % items.length) + items.length) % items.length;
      this.popupSelectedIdx = clamped;
      const maxVisible = Math.min(8, items.length);
      if (clamped < this.popupScrollOffset) {
        this.popupScrollOffset = clamped;
      } else if (clamped >= this.popupScrollOffset + maxVisible) {
        this.popupScrollOffset = clamped - maxVisible + 1;
      }
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setModalState(state: ModalRenderState | undefined): void {
    this.modalState = state;
    if (!state) {
      this.lastModalHitbox = undefined;
      this.modalMaxScroll = 0;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  getModalMaxScroll(): number {
    return this.modalMaxScroll;
  }

  getModalBodyRows(): number {
    return this.modalBodyRows;
  }

  loadSessionMessages(messages: readonly ChatMessage[], sessionId?: string): void {
    this.entries.length = 0;
    this.scrollOffset = 0;
    this.sessionTitle = sessionId ? `Session: ${sessionId}` : "";
    for (const msg of messages) {
      if (msg.role === "user") {
        if (this.sessionTitle === "" || this.sessionTitle.startsWith("Session: ")) {
          this.sessionTitle = summarizeSessionTitle(msg.content);
        }
        this.entries.push({ kind: "user", text: msg.content });
      } else if (msg.role === "assistant" && msg.content.trim() !== "") {
        this.entries.push({ kind: "assistant", text: msg.content });
      }
    }
    if (this.altScreenActive) {
      this.out.write(setTerminalTitle(this.sessionTitle ? `LinCode · ${this.sessionTitle}` : "LinCode"));
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  hitTest(x: number, y: number): HitTestResult {
    const modal = this.lastModalHitbox;
    if (modal) {
      if (
        modal.backLeft !== undefined &&
        modal.backRight !== undefined &&
        y === modal.closeRow &&
        x >= modal.backLeft &&
        x <= modal.backRight
      ) {
        return { target: "modal_back" };
      }
      if (y === modal.closeRow && x >= modal.closeLeft && x <= modal.closeRight) {
        return { target: "modal_close" };
      }
      for (const act of modal.actions) {
        if (y === act.row && x >= act.left && x <= act.right) {
          return { target: "modal_action", key: act.key };
        }
      }
      if (
        x >= modal.left &&
        x < modal.left + modal.width &&
        y >= modal.top &&
        y < modal.top + modal.height
      ) {
        const relRow = y - modal.itemStartRow;
        if (relRow >= 0 && relRow < modal.visibleItems.length) {
          const index = modal.startIdx + relRow;
          const item = modal.visibleItems[relRow]!;
          return { target: "modal_item", index, item };
        }
        return { target: "modal_box" };
      }
      return { target: "outside" };
    }

    const popup = this.lastPopupHitbox;
    if (
      popup &&
      x >= popup.left &&
      x < popup.left + popup.width &&
      y >= popup.top &&
      y < popup.top + popup.height
    ) {
      const relRow = y - popup.itemStartRow;
      if (relRow >= 0 && relRow < popup.visibleItems.length) {
        const index = popup.startIdx + relRow;
        const item = popup.visibleItems[relRow]!;
        return { target: "popup_item", index, item };
      }
      return { target: "popup_box" };
    }

    const input = this.lastInputHitbox;
    if (
      input &&
      x >= input.left &&
      x < input.left + input.width &&
      y >= input.top &&
      y < input.top + input.height
    ) {
      const targetCol = Math.max(0, x - input.textStartCol);
      let widthAcc = 0;
      let cursorIndex = 0;
      for (const ch of this.inputText) {
        const cw = displayWidth(ch);
        if (widthAcc + cw / 2 > targetCol) {
          break;
        }
        widthAcc += cw;
        cursorIndex += ch.length;
      }
      return { target: "input", cursorIndex };
    }

    return { target: "outside" };
  }

  scrollBy(deltaLines: number): void {
    if (!this.out.isTTY) {
      return;
    }
    this.scrollOffset = Math.max(0, this.scrollOffset + deltaLines);
    this.renderViewport();
  }

  appendUserMessage(text: string): void {
    if (this.sessionTitle === "") {
      this.sessionTitle = summarizeSessionTitle(text);
      if (this.altScreenActive) {
        this.out.write(setTerminalTitle(`LinCode · ${this.sessionTitle}`));
      }
    }
    this.entries.push({ kind: "user", text });
    this.scrollOffset = 0;
    if (!this.out.isTTY) {
      this.out.write(`${this.style.accent("❯")} ${text}\n`);
      return;
    }
    this.renderViewport();
  }

  renderPromptHeader(): void {
    if (!this.out.isTTY) {
      const w = Math.min(76, this.getCols() - 2);
      this.out.write(this.style.gray("─".repeat(w)) + "\n");
    }
  }

  getPromptPrefix(): string {
    return `${this.style.accent("❯")} `;
  }

  beginTurn(): void {
    this.turnStartMs = Date.now();
    this.thinkingStartMs = this.turnStartMs;
    this.isBusy = true;
    this.currentStep = 1;
    this.busyLabel = "Thinking...";
    this.hasStreamedTextInSegment = false;
    this.toolStarts.clear();
    this.scrollOffset = 0;
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  startThinking(step: number): void {
    this.stopSpinner();
    this.currentStep = step;
    if (step === 1 && this.turnStartMs > 0) {
      this.thinkingStartMs = this.turnStartMs;
    } else {
      this.thinkingStartMs = Date.now();
    }
    this.hasStreamedTextInSegment = false;
    this.busyLabel = step > 1 ? `Thinking (step ${step})...` : "Thinking...";

    if (!this.out.isTTY) {
      this.out.write(this.style.dim(`… Step ${step} thinking\n`));
      return;
    }

    this.removeThinkingEntry();
    this.entries.push({ kind: "thinking", step });
    this.spinnerFrame = 0;
    this.renderViewport();
    this.spinnerTimer = setInterval(() => {
      this.spinnerFrame += 1;
      this.renderViewport();
    }, 120);
  }

  private removeThinkingEntry(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]?.kind === "thinking") {
        this.entries.splice(i, 1);
      }
    }
  }

  stopSpinner(): void {
    if (this.spinnerTimer !== undefined) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  onTextDelta(delta: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.busyLabel = "Streaming...";
    if (!this.hasStreamedTextInSegment) {
      this.hasStreamedTextInSegment = true;
      if (!this.out.isTTY) {
        this.out.write(`${this.style.accent("◆")} `);
      } else {
        this.entries.push({ kind: "assistant", text: "" });
      }
    }

    if (!this.out.isTTY) {
      this.out.write(delta);
      return;
    }

    const last = this.entries.at(-1);
    if (last && last.kind === "assistant") {
      last.text += delta;
    } else {
      this.entries.push({ kind: "assistant", text: delta });
    }
    this.scrollOffset = 0;
    this.renderViewport();
  }

  onToolStart(callId: string, name: string, rawArguments?: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.busyLabel = `Running ${name}...`;
    if (this.hasStreamedTextInSegment && !this.out.isTTY) {
      this.out.write("\n");
    }
    this.hasStreamedTextInSegment = false;
    this.toolStarts.set(callId, Date.now());
    const argsPreview = formatArgsPreview(rawArguments);

    if (!this.out.isTTY) {
      const header = argsPreview
        ? `${this.style.cyan(name)}${this.style.dim(`(${argsPreview})`)}`
        : this.style.cyan(name);
      this.out.write(`  ${this.style.gray("╭─")} ${this.style.cyan("⚙")} ${header}\n`);
      return;
    }

    this.entries.push({
      kind: "tool",
      callId,
      name,
      argsPreview,
      status: "running"
    });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  onToolEnd(callId: string, name: string, ok: boolean, outputPreview?: string): void {
    const startMs = this.toolStarts.get(callId);
    this.toolStarts.delete(callId);
    const elapsedMs = startMs !== undefined ? Date.now() - startMs : undefined;
    const compact = (outputPreview ?? "").replace(/\r?\n/g, " ⏎ ").trim();
    const preview =
      compact.length > 72 ? `${compact.slice(0, 69)}...` : compact || (ok ? "done" : "failed");

    if (!this.out.isTTY) {
      const elapsedText = elapsedMs !== undefined ? ` ${this.style.gray(`(${elapsedMs}ms)`)}` : "";
      const icon = ok ? this.style.green("✓") : this.style.red("✗");
      const previewStyled = ok ? this.style.dim(preview) : this.style.red(preview);
      this.out.write(`  ${this.style.gray("╰─")} ${icon} ${previewStyled}${elapsedText}\n`);
      return;
    }

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry && entry.kind === "tool" && entry.callId === callId) {
        entry.status = ok ? "ok" : "error";
        entry.resultPreview = preview;
        if (elapsedMs !== undefined) {
          entry.elapsedMs = elapsedMs;
        }
        break;
      }
    }
    // 兜底：若未找到对应 start，补一条记录
    if (!this.entries.some((e) => e.kind === "tool" && e.callId === callId)) {
      this.entries.push({
        kind: "tool",
        callId,
        name,
        argsPreview: "",
        status: ok ? "ok" : "error",
        resultPreview: preview,
        elapsedMs
      });
    }
    this.scrollOffset = 0;
    this.renderViewport();
  }

  onTurnEnd(summary: TurnSummary): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    this.busyLabel = "";
    if (summary.usage) {
      this.lastTokens += summary.usage.totalTokens;
    }
    const elapsedSec = ((Date.now() - this.turnStartMs) / 1000).toFixed(2);
    const frozenSummary: TurnSummary = {
      ...summary,
      mode: summary.mode ?? this.bannerInfo?.mode ?? "build"
    };

    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      this.out.write(this.formatTurnSummaryLine(frozenSummary, elapsedSec) + "\n\n");
      return;
    }

    this.hasStreamedTextInSegment = false;
    this.entries.push({ kind: "turn_summary", summary: frozenSummary, elapsedSec });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderInfo(message: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${this.style.cyan("ℹ")} ${message}\n`);
      return;
    }
    this.entries.push({ kind: "info", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderInfoRaw(line: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${line}\n`);
      return;
    }
    this.entries.push({ kind: "raw", text: line });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderWarning(message: string): void {
    this.stopSpinner();
    if (!this.out.isTTY) {
      this.out.write(`${this.style.yellow("⚠")} ${this.style.yellow(message)}\n`);
      return;
    }
    this.entries.push({ kind: "warning", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  renderError(message: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      this.out.write(`${this.style.red("✗ 错误:")} ${message}\n\n`);
      return;
    }
    this.hasStreamedTextInSegment = false;
    this.entries.push({ kind: "error", text: message });
    this.scrollOffset = 0;
    this.renderViewport();
  }

  clearScreen(): void {
    this.entries.length = 0;
    this.sessionTitle = "";
    this.scrollOffset = 0;
    if (this.altScreenActive) {
      this.out.write(setTerminalTitle("LinCode"));
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  dispose(): void {
    this.stopSpinner();
    this.exitAltScreen();
  }

  /**
   * 完整视口渲染（仅 TTY 模式）。
   */
  renderViewport(): void {
    if (!this.out.isTTY) {
      return;
    }

    const cols = this.getCols();
    const rows = this.getRows();
    const s = this.style;

    const frameParts: string[] = [ANSI_HIDE_CURSOR, ANSI_CLEAR_SCREEN];

    if (this.entries.length === 0 && this.bannerInfo) {
      // OpenCode 风格居中大 Logo + 宽松留白 + 居中输入框首页
      const cardW = Math.max(50, Math.min(76, cols - 8));
      const cardLeft = Math.max(3, Math.floor((cols - cardW) / 2) + 1);
      const logoLines = this.buildBigLogoLines(); // 4 行高
      const subtitle = `${this.themeText("/help")} ${s.dim(`for commands · v${APP_VERSION}`)}`;

      // 总高度：logo(4) + gap(1) + subtitle(1) + gap(2) + card(5) + gap(1) + hint(1) = 15 行
      const totalH = 15;
      const startRow = Math.max(2, Math.floor((rows - 2 - totalH) / 2));

      for (let i = 0; i < logoLines.length; i++) {
        const line = logoLines[i]!;
        const pad = Math.max(1, Math.floor((cols - displayWidth(line)) / 2) + 1);
        frameParts.push(moveTo(startRow + i, pad) + line);
      }

      const subPad = Math.max(1, Math.floor((cols - displayWidth(subtitle)) / 2) + 1);
      frameParts.push(moveTo(startRow + 5, subPad) + subtitle);

      const cardTop = startRow + 8;
      const hintRow = cardTop + 6;
      const cwdText = s.dim(truncatePlain(this.bannerInfo.cwd, Math.max(14, cardW - 30)));
      const keysText = `${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("/")} ${s.dim("commands")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
      const hintGap = Math.max(1, cardW - displayWidth(cwdText) - displayWidth(keysText));
      frameParts.push(moveTo(hintRow, cardLeft) + cwdText + " ".repeat(hintGap) + keysText);

      // 底部角落状态栏（留出 1 行底边距与左右边距，对齐 OpenCode 风格）
      const footerRow = Math.max(hintRow + 2, rows - 1);
      const footerLeft = `${s.green("●")} ${s.dim(`${this.bannerInfo.toolNames.length} tools loaded`)} ${s.gray("/tools")}`;
      const footerRight = s.dim(APP_VERSION);
      const footerGap = Math.max(1, cols - displayWidth(footerLeft) - displayWidth(footerRight) - 6);
      frameParts.push(moveTo(footerRow, 4) + footerLeft + " ".repeat(footerGap) + footerRight);

      const { cardLines, cursorColOffset } = this.buildInputCardLines(
        cardW,
        this.bannerInfo,
        'Ask anything... "帮我计算 2+3"'
      );
      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3
      };

      const renderCardTo = (parts: string[]): void => {
        for (let i = 0; i < cardLines.length; i++) {
          parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
        }
      };

      let output = "";
      if (this.modalState) {
        renderCardTo(frameParts);
        output = frameParts.join("");
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const modalParts: string[] = [];
        this.appendCenteredModal(modalParts, cols, rows);
        output += modalParts.join("");
      } else if (this.popupItems.length > 0 && !this.isBusy) {
        // 背景暗化，但输入卡片与命令弹窗同时保持全亮高亮
        output = frameParts.join("");
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const activeParts: string[] = [];
        renderCardTo(activeParts);
        this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        activeParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
        output += activeParts.join("");
      } else {
        renderCardTo(frameParts);
        this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        output = frameParts.join("");
        if (!this.isBusy) {
          output += moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
        }
      }

      this.out.write(output);
      return;
    }

    // 对话模式：顶部会话标题栏（无分割线，留白 1 行）+ 中部可滚动对话区 + 底部固定 5 行输入卡 + 1 行间距 + 状态栏
    const headerRows = 2;
    const footerRows = 7; // card(5) + gap(1) + status(1)
    const bodyHeight = Math.max(4, rows - headerRows - footerRows);

    const titleText = this.sessionTitle || "New Session";
    const maxTitleW = Math.max(16, cols - 8);
    const displayTitle = truncateByDisplayWidth(titleText, maxTitleW);
    frameParts.push(moveTo(1, 3) + s.bgPanel(` ${s.brightWhite(s.bold(displayTitle))} `));

    const renderedLines = this.buildTranscriptLines(cols - 4);
    const maxScroll = Math.max(0, renderedLines.length - bodyHeight);
    if (this.scrollOffset > maxScroll) {
      this.scrollOffset = maxScroll;
    }
    const endIdx = renderedLines.length - this.scrollOffset;
    const startIdx = Math.max(0, endIdx - bodyHeight);
    const visible = renderedLines.slice(startIdx, endIdx);

    for (let i = 0; i < visible.length; i++) {
      frameParts.push(moveTo(headerRows + 1 + i, 3) + visible[i]!);
    }

    // 底部固定输入卡片（与最底行状态栏之间间隔 1 行）
    const cardW = Math.max(40, cols - 4);
    const cardLeft = 3;
    const cardTop = rows - 6;
    const { cardLines, cursorColOffset } = this.buildInputCardLines(
      cardW,
      this.bannerInfo,
      "Ask anything... (/help 查看命令)"
    );
    this.lastInputHitbox = {
      left: cardLeft,
      top: cardTop,
      width: cardW,
      height: cardLines.length,
      textStartCol: cardLeft + 3
    };

    // 最底行状态栏（上方留 1 行黑色间距）
    const cwd = this.bannerInfo?.cwd ?? process.cwd();
    const statusLeft = s.dim(truncatePlain(cwd, Math.max(14, cols - 42)));
    const scrollHint =
      this.scrollOffset > 0 ? `${s.yellow(`↑${this.scrollOffset}`)} · ` : "";
    const tokenText = this.lastTokens > 0 ? `${this.lastTokens} tokens · ` : "";
    const statusRight = this.isBusy
      ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+c")} ${s.dim("cancel")}`
      : `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("/")} ${s.dim("commands")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
    const statusGap = Math.max(1, cols - displayWidth(statusLeft) - displayWidth(statusRight) - 4);
    frameParts.push(moveTo(rows, 3) + statusLeft + " ".repeat(statusGap) + statusRight);

    const renderCardTo = (parts: string[]): void => {
      for (let i = 0; i < cardLines.length; i++) {
        parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
      }
    };

    let output = "";
    if (this.modalState) {
      renderCardTo(frameParts);
      output = frameParts.join("");
      if (s.enabled) {
        output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
      }
      const modalParts: string[] = [];
      this.appendCenteredModal(modalParts, cols, rows);
      output += modalParts.join("");
    } else if (this.popupItems.length > 0 && !this.isBusy) {
      // 背景对话区暗化，输入框与命令弹窗同时全亮高亮，确保打字筛选清晰可见
      output = frameParts.join("");
      if (s.enabled) {
        output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
      }
      const activeParts: string[] = [];
      renderCardTo(activeParts);
      this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      activeParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
      output += activeParts.join("");
    } else {
      renderCardTo(frameParts);
      this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      output = frameParts.join("");
      if (!this.isBusy) {
        output += moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
      }
    }

    this.out.write(output);
  }

  private paintSurfaceRow(
    rawInner: string,
    innerW: number,
    bgCode = BG_MODAL_SURFACE,
    selectedBar = false
  ): string {
    const padded = padDisplayEnd(truncateStyled(rawInner, innerW), innerW);
    if (!this.style.enabled) {
      const prefix = selectedBar ? "▌ " : "  ";
      return `${prefix}${padded}  `;
    }
    const preserved = padded.replaceAll("\x1b[0m", `\x1b[0m${bgCode}`);
    const leftPrefix = selectedBar
      ? `\x1b[${this.themeBarCode()}m${bgCode}▌ `
      : `${bgCode}  `;
    return `${leftPrefix}${preserved}  \x1b[0m`;
  }

  private appendCenteredModal(frameParts: string[], cols: number, rows: number): void {
    const modal = this.modalState;
    if (!modal) {
      this.lastModalHitbox = undefined;
      this.modalMaxScroll = 0;
      return;
    }

    const s = this.style;
    const modalW = Math.max(46, Math.min(cols - 8, Math.floor(cols * 0.66)));
    const innerW = modalW - 4; // 左右各 2 列内边距

    const hasLines = modal.lines !== undefined && modal.lines.length > 0;
    const displayLines = hasLines
      ? modal.lines!.flatMap((line) => (line === "" ? [""] : wrapDisplayLines(line, innerW)))
      : [];
    const rawItems = modal.items ?? [];
    const maxBodyRows = Math.max(4, rows - 12);
    this.modalBodyRows = maxBodyRows;
    const bodyCount = hasLines
      ? Math.min(maxBodyRows, displayLines.length)
      : Math.max(1, Math.min(maxBodyRows, rawItems.length));

    const hasFooterRow = Boolean(
      modal.statusMessage ||
        (modal.actions && modal.actions.length > 0) ||
        modal.footerHint ||
        (hasLines && displayLines.length > bodyCount)
    );
    const overhead =
      2 + // 顶部与底部各 1 行留白
      2 + // 标题行 + 标题下方 1 行留白
      (modal.searchable ? 2 : 0) + // 可选搜索行 + 下方 1 行留白
      (modal.subtitle ? 1 : 0) +
      (hasFooterRow ? 2 : 0); // 上方 1 行留白 + 页脚/操作行

    const modalH = Math.min(rows - 2, bodyCount + overhead);
    const left = Math.max(2, Math.floor((cols - modalW) / 2) + 1);
    const top = Math.max(2, Math.floor((rows - modalH) / 2) + 1);

    const paintRow = (
      rawInner: string,
      bgCode = BG_MODAL_SURFACE,
      selectedBar = false
    ): string => this.paintSurfaceRow(rawInner, innerW, bgCode, selectedBar);

    let curRow = top;

    // 1. 顶部留白
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    // 2. 加粗蓝色标题行 + 右对齐 [← back] esc
    const escLabel = "esc";
    const backLabel = modal.canGoBack ? "← back" : "";
    const rightControlsText = backLabel ? `${backLabel}  ${escLabel}` : escLabel;
    const rightControlsStyled = backLabel
      ? `${this.themeText(backLabel)}  ${s.dim(escLabel)}`
      : s.dim(escLabel);
    const titleRaw = modal.title;
    const maxTitleW = Math.max(12, innerW - displayWidth(rightControlsText) - 2);
    const titleTrunc = truncateByDisplayWidth(titleRaw, maxTitleW);
    const titleStyled = s.bold(this.themeText(titleTrunc));
    const headerGap = Math.max(1, innerW - displayWidth(titleTrunc) - displayWidth(rightControlsText));
    frameParts.push(
      moveTo(curRow, left) +
        paintRow(`${titleStyled}${" ".repeat(headerGap)}${rightControlsStyled}`)
    );
    const controlsStart = left + 2 + displayWidth(titleTrunc) + headerGap;
    const backLeft = backLabel ? controlsStart : undefined;
    const backRight = backLabel ? controlsStart + displayWidth(backLabel) - 1 : undefined;
    const closeLeft = backLabel ? controlsStart + displayWidth(backLabel) + 2 : controlsStart;
    const closeRight = closeLeft + escLabel.length - 1;
    const closeRow = curRow;
    curRow += 1;

    // 3. 标题下方固定空一行
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    // 4. 可选搜索输入行（下方空一行）
    let searchCursorPos: { row: number; col: number } | undefined;
    if (modal.searchable) {
      const searchText =
        modal.query.length > 0 ? s.brightWhite(modal.query) : s.muted("Type to filter...");
      frameParts.push(moveTo(curRow, left) + paintRow(`${this.themeText(">")} ${searchText}`));
      searchCursorPos = {
        row: curRow,
        col: left + 4 + displayWidth(modal.query)
      };
      curRow += 1;
      frameParts.push(moveTo(curRow, left) + paintRow(""));
      curRow += 1;
    }

    // 5. 可选分组副标题
    if (modal.subtitle) {
      frameParts.push(moveTo(curRow, left) + paintRow(s.dim(modal.subtitle)));
      curRow += 1;
    }

    // 6. 主体列表或文本行
    const itemStartRow = curRow;
    let startIdx = 0;
    let visibleItems: readonly DialogOption[] = [];

    if (hasLines) {
      this.modalMaxScroll = Math.max(0, displayLines.length - bodyCount);
      startIdx = Math.max(0, Math.min(modal.scrollOffset, this.modalMaxScroll));
      const slice = displayLines.slice(startIdx, startIdx + bodyCount);
      for (const line of slice) {
        frameParts.push(moveTo(curRow, left) + paintRow(line));
        curRow += 1;
      }
    } else if (rawItems.length === 0) {
      this.modalMaxScroll = 0;
      frameParts.push(moveTo(curRow, left) + paintRow(s.dim("No matching items")));
      curRow += 1;
    } else {
      this.modalMaxScroll = Math.max(0, rawItems.length - bodyCount);
      startIdx = Math.max(0, Math.min(modal.scrollOffset, this.modalMaxScroll));
      visibleItems = rawItems.slice(startIdx, startIdx + bodyCount);
      for (let i = 0; i < visibleItems.length; i++) {
        const item = visibleItems[i]!;
        if (item.isHeader) {
          frameParts.push(
            moveTo(curRow, left) + paintRow(s.purple(item.label), BG_MODAL_SURFACE, false)
          );
          curRow += 1;
          continue;
        }
        const absIdx = startIdx + i;
        const isSelected = absIdx === modal.selectedIndex;
        const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

        const selectDot = isSelected ? ` ${s.bold(this.themeText("•"))} ` : "   ";
        const badgePrefix = item.badge ? `${s.green(item.badge)} ` : "";
        const labelRaw = `${badgePrefix}${item.label}`;
        const labelColW = Math.min(26, Math.max(14, Math.floor(innerW * 0.36)));
        const labelTrunc = truncateByDisplayWidth(labelRaw, labelColW);
        const labelPadded = padDisplayEnd(labelTrunc, labelColW);
        const labelStyled = isSelected
          ? s.bold(this.themeText(labelPadded))
          : this.themeText(labelPadded);

        const descMaxW = Math.max(8, innerW - labelColW - 5);
        const descRaw = item.description ?? "";
        const descTrunc = truncateByDisplayWidth(descRaw, descMaxW);
        const descStyled = isSelected ? s.brightWhite(descTrunc) : s.muted(descTrunc);

        frameParts.push(
          moveTo(curRow, left) +
            paintRow(`${selectDot}${labelStyled}  ${descStyled}`, rowBg, isSelected)
        );
        curRow += 1;
      }
    }

    // 6. 页脚与可点击操作栏
    const actionHitboxes: ModalActionHitbox[] = [];
    if (hasFooterRow) {
      frameParts.push(moveTo(curRow, left) + paintRow(""));
      curRow += 1;

      if (modal.statusMessage) {
        frameParts.push(moveTo(curRow, left) + paintRow(modal.statusMessage));
        curRow += 1;
      } else if (modal.actions && modal.actions.length > 0) {
        let colCursor = left + 2;
        const parts: string[] = [];
        for (const act of modal.actions) {
          const btnText = act.label;
          const w = displayWidth(btnText);
          actionHitboxes.push({
            key: act.key,
            left: colCursor,
            right: colCursor + w - 1,
            row: curRow
          });
          parts.push(s.dim(btnText), "   ");
          colCursor += w + 3;
        }
        frameParts.push(moveTo(curRow, left) + paintRow(parts.join("")));
        curRow += 1;
      } else if (modal.footerHint || (hasLines && displayLines.length > bodyCount)) {
        const rangeInfo =
          hasLines && displayLines.length > bodyCount
            ? `${startIdx + 1}-${Math.min(displayLines.length, startIdx + bodyCount)}/${displayLines.length}`
            : "";
        const hintText = [modal.footerHint ?? "", rangeInfo].filter(Boolean).join(" · ");
        if (hintText) {
          frameParts.push(moveTo(curRow, left) + paintRow(s.dim(hintText)));
          curRow += 1;
        }
      }
    }

    // 7. 底部留白
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    this.lastModalHitbox = {
      left,
      top,
      width: modalW,
      height: curRow - top,
      backLeft,
      backRight,
      closeLeft,
      closeRight,
      closeRow,
      itemStartRow,
      startIdx,
      visibleItems,
      actions: actionHitboxes
    };

    if (searchCursorPos) {
      frameParts.push(
        moveTo(searchCursorPos.row, searchCursorPos.col) + ANSI_SHOW_CURSOR
      );
    }
  }

  private appendSlashPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    if (this.isBusy || this.popupItems.length === 0) {
      this.lastPopupHitbox = undefined;
      return;
    }

    const s = this.style;
    const spaceAbove = cardTop - 2;
    const maxAllowedAbove = Math.max(3, spaceAbove - 4);
    const maxVisible = Math.min(8, maxAllowedAbove, this.popupItems.length);
    // 顶部留白(1) + 标题行(1) + 标题下方留白(1) + 列表(maxVisible) + 底部留白(1)
    const boxH = maxVisible + 4;
    const boxW = cardW;
    const innerW = boxW - 4;

    const placeAbove = spaceAbove >= boxH || cardTop + cardHeight + boxH > rows;
    const top = placeAbove ? Math.max(2, cardTop - boxH) : cardTop + cardHeight;

    const startIdx = Math.max(
      0,
      Math.min(this.popupScrollOffset, Math.max(0, this.popupItems.length - maxVisible))
    );
    const visibleItems = this.popupItems.slice(startIdx, startIdx + maxVisible);
    const cmdColW = Math.min(24, Math.max(14, Math.floor(innerW * 0.34)));

    let curRow = top;
    // 1. 上边界留白
    frameParts.push(moveTo(curRow, cardLeft) + this.paintSurfaceRow("", innerW));
    curRow += 1;

    // 2. 加粗蓝色标题行
    const titleLeft = s.bold(this.themeText("Commands"));
    const titleRight = s.muted(`${this.popupSelectedIdx + 1}/${this.popupItems.length} · esc`);
    const titleGap = Math.max(1, innerW - displayWidth(titleLeft) - displayWidth(titleRight));
    frameParts.push(
      moveTo(curRow, cardLeft) +
        this.paintSurfaceRow(`${titleLeft}${" ".repeat(titleGap)}${titleRight}`, innerW)
    );
    curRow += 1;

    // 3. 标题与候选内容空一行
    frameParts.push(moveTo(curRow, cardLeft) + this.paintSurfaceRow("", innerW));
    curRow += 1;

    const itemStartRow = curRow;
    for (let i = 0; i < visibleItems.length; i++) {
      const item = visibleItems[i]!;
      const absIdx = startIdx + i;
      const isSelected = absIdx === this.popupSelectedIdx;
      const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

      const labelRaw = truncateByDisplayWidth(item.usage ?? item.name, cmdColW);
      const labelPadded = padDisplayEnd(labelRaw, cmdColW);
      const labelStyled = isSelected
        ? s.bold(this.themeText(labelPadded))
        : this.themeText(labelPadded);

      const descMaxW = Math.max(8, innerW - cmdColW - 2);
      const descTrunc = truncateByDisplayWidth(item.description, descMaxW);
      const descStyled = isSelected ? s.brightWhite(descTrunc) : s.muted(descTrunc);

      frameParts.push(
        moveTo(curRow, cardLeft) +
          this.paintSurfaceRow(`${labelStyled}  ${descStyled}`, innerW, rowBg, isSelected)
      );
      curRow += 1;
    }

    // 5. 下边界留白
    frameParts.push(moveTo(curRow, cardLeft) + this.paintSurfaceRow("", innerW));
    curRow += 1;

    this.lastPopupHitbox = {
      left: cardLeft,
      top,
      width: boxW,
      height: curRow - top,
      itemStartRow,
      startIdx,
      visibleItems
    };
  }

  /**
   * OpenCode 风格两段式大写 3D 阴影像素方块 Logo：LIN (浅灰+暗影) + CODE (亮白+暗影)
   * 所有字符统一为 6×8 像素点阵（6 列宽 × 4 终端行高），比例舒展、笔画与内腔留白均衡。
   */
  private buildBigLogoLines(): string[] {
    const linGlyphs = [
      // L (6x8)
      [
        "MM....",
        "MM....",
        "MM....",
        "MM....",
        "MM....",
        "MM....",
        "MMSSSS",
        "MMMMMM"
      ],
      // I (6x8)
      [
        "MMMMMM",
        "SSMMSS",
        "..MM..",
        "..MM..",
        "..MM..",
        "..MM..",
        "SSMMSS",
        "MMMMMM"
      ],
      // N (6x8)
      [
        "MM..MM",
        "MMM.MM",
        "MMMMMM",
        "MM.MMM",
        "MM..MM",
        "MM..MM",
        "MM..MM",
        "MM..MM"
      ]
    ];

    const codeGlyphs = [
      // C (6x8)
      [
        "MMMMMM",
        "MMSSSS",
        "MM....",
        "MM....",
        "MM....",
        "MM....",
        "MMSSSS",
        "MMMMMM"
      ],
      // O (6x8)
      [
        "MMMMMM",
        "MMSSMM",
        "MM..MM",
        "MM..MM",
        "MM..MM",
        "MM..MM",
        "MMSSMM",
        "MMMMMM"
      ],
      // D (6x8)
      [
        "MMMMM.",
        "MMSSMM",
        "MM..MM",
        "MM..MM",
        "MM..MM",
        "MM..MM",
        "MMSSMM",
        "MMMMM."
      ],
      // E (6x8)
      [
        "MMMMMM",
        "MMSSSS",
        "MM....",
        "MMMMM.",
        "MMSSSS",
        "MM....",
        "MMSSSS",
        "MMMMMM"
      ]
    ];

    const renderGroup = (glyphs: string[][], fgMain: string): string[] => {
      const fgShadow = "38;5;238";
      const bgShadow = "48;5;238";
      const rows: string[] = ["", "", "", ""];

      for (let g = 0; g < glyphs.length; g++) {
        const bitmap = glyphs[g]!;
        const w = bitmap[0]!.length;
        for (let tr = 0; tr < 4; tr++) {
          const topRow = bitmap[tr * 2]!;
          const botRow = bitmap[tr * 2 + 1]!;
          let seg = "";
          for (let c = 0; c < w; c++) {
            const t = topRow[c]!;
            const b = botRow[c]!;
            if (t === "M" && b === "M") {
              seg += this.style.pixel(fgMain, null, "█");
            } else if (t === "S" && b === "S") {
              seg += this.style.pixel(fgShadow, null, "█");
            } else if (t === "M" && b === "S") {
              seg += this.style.pixel(fgMain, bgShadow, "▀");
            } else if (t === "S" && b === "M") {
              seg += this.style.pixel(fgMain, bgShadow, "▄");
            } else if (t === "M" && b === ".") {
              seg += this.style.pixel(fgMain, null, "▀");
            } else if (t === "." && b === "M") {
              seg += this.style.pixel(fgMain, null, "▄");
            } else if (t === "S" && b === ".") {
              seg += this.style.pixel(fgShadow, null, "▀");
            } else if (t === "." && b === "S") {
              seg += this.style.pixel(fgShadow, null, "▄");
            } else {
              seg += " ";
            }
          }
          rows[tr] += (g > 0 ? " " : "") + seg;
        }
      }
      return rows;
    };

    const leftRows = renderGroup(linGlyphs, "38;5;246");
    const rightRows = renderGroup(codeGlyphs, "97");
    return [0, 1, 2, 3].map((i) => `${leftRows[i]!} ${rightRows[i]!}`);
  }

  private buildInputCardLines(
    cardWidth: number,
    info: BannerInfo | undefined,
    placeholderText: string
  ): { cardLines: string[]; cursorColOffset: number } {
    const s = this.style;
    const innerWidth = Math.max(20, cardWidth - 3);

    let row2Content = "";
    let cursorColOffset = 3; // '▎'(1) + ' '(1) + ' '(1)

    if (this.isBusy) {
      row2Content = ` ${s.dim("生成中... 按 Ctrl+C 取消")}`;
    } else if (this.inputText.length === 0) {
      row2Content = ` ${s.dim(placeholderText)}`;
    } else {
      const maxInputWidth = Math.max(10, innerWidth - 2);
      const beforeCursor = this.inputText.slice(0, this.inputCursor);
      const afterCursor = this.inputText.slice(this.inputCursor);
      let displayInput = this.inputText;
      let displayBefore = beforeCursor;

      if (displayWidth(displayInput) > maxInputWidth) {
        const tail = afterCursor.slice(0, 8);
        displayBefore = sliceTailByWidth(
          beforeCursor,
          Math.max(4, maxInputWidth - displayWidth(tail))
        );
        displayInput = displayBefore + tail;
      }

      row2Content = ` ${s.brightWhite(displayInput)}`;
      cursorColOffset = 3 + displayWidth(displayBefore);
    }

    const modelName = formatModelDisplayName(info?.modelName ?? "LinCode");
    const toolCount = info?.toolNames.length ?? 0;
    const barColor = this.themeBarCode();
    const modeLabel = this.themeText(this.isBuildMode() ? "Build" : "Plan");
    const metaContent = ` ${modeLabel} ${s.gray("·")} ${s.brightWhite(modelName)} ${s.gray("·")} ${s.accent(`${toolCount} tools`)}`;

    return {
      cardLines: [
        s.cardHalfTop(innerWidth, barColor),
        s.cardRow(barColor, row2Content, innerWidth),
        s.cardRow(barColor, "", innerWidth),
        s.cardRow(barColor, metaContent, innerWidth),
        s.cardHalfBottom(innerWidth, barColor)
      ],
      cursorColOffset
    };
  }

  private buildTranscriptLines(maxWidth: number): string[] {
    const s = this.style;
    const lines: string[] = [];

    for (const entry of this.entries) {
      switch (entry.kind) {
        case "user": {
          const panelInner = Math.max(20, maxWidth - 3);
          const wrapped = wrapDisplayLines(entry.text, panelInner - 1);
          const barColor = this.themeBarCode();
          lines.push(s.cardHalfTop(panelInner, barColor));
          for (const wLine of wrapped) {
            lines.push(s.cardRow(barColor, ` ${s.brightWhite(wLine)}`, panelInner));
          }
          lines.push(s.cardHalfBottom(panelInner, barColor));
          lines.push("");
          break;
        }
        case "thinking": {
          const frame = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length]!;
          const sec = Math.max(0, Math.floor((Date.now() - this.thinkingStartMs) / 1000));
          const label = entry.step > 1 ? `Thinking (step ${entry.step})...` : "Thinking...";
          lines.push(`${s.accent(frame)} ${s.dim(`${label} ${sec}s`)}`);
          lines.push("");
          break;
        }
        case "assistant": {
          const wrapped = wrapDisplayLines(entry.text, maxWidth - 3);
          for (let i = 0; i < wrapped.length; i++) {
            const prefix = i === 0 ? `${s.accent("◆")} ` : "  ";
            lines.push(prefix + wrapped[i]!);
          }
          break;
        }
        case "tool": {
          const header = entry.argsPreview
            ? `${s.cyan(entry.name)}${s.dim(`(${entry.argsPreview})`)}`
            : s.cyan(entry.name);
          lines.push(`  ${s.gray("╭─")} ${s.cyan("⚙")} ${header}`);
          if (entry.status === "running") {
            lines.push(`  ${s.gray("╰─")} ${s.yellow("⟳")} ${s.dim("running...")}`);
          } else {
            const icon = entry.status === "ok" ? s.green("✓") : s.red("✗");
            const elapsedText =
              entry.elapsedMs !== undefined ? ` ${s.gray(`(${entry.elapsedMs}ms)`)}` : "";
            const previewStyled =
              entry.status === "ok"
                ? s.dim(entry.resultPreview ?? "done")
                : s.red(entry.resultPreview ?? "failed");
            lines.push(`  ${s.gray("╰─")} ${icon} ${previewStyled}${elapsedText}`);
          }
          break;
        }
        case "turn_summary": {
          lines.push("");
          lines.push(this.formatTurnSummaryLine(entry.summary, entry.elapsedSec));
          lines.push("");
          break;
        }
        case "info": {
          for (const line of wrapDisplayLines(entry.text, maxWidth - 3)) {
            lines.push(`${s.cyan("ℹ")} ${line}`);
          }
          break;
        }
        case "warning": {
          for (const line of wrapDisplayLines(entry.text, maxWidth - 3)) {
            lines.push(`${s.yellow("⚠")} ${s.yellow(line)}`);
          }
          break;
        }
        case "error": {
          for (const line of wrapDisplayLines(entry.text, maxWidth - 8)) {
            lines.push(`${s.red("✗ 错误:")} ${line}`);
          }
          lines.push("");
          break;
        }
        case "raw": {
          lines.push(entry.text);
          break;
        }
      }
    }

    return lines;
  }

  private formatTurnSummaryLine(summary: TurnSummary, elapsedSec: string): string {
    const s = this.style;
    const modeBadge =
      summary.mode === "plan" ? s.blue("Plan") : s.purple("Build");
    const statusBadge =
      summary.status === "completed"
        ? modeBadge
        : summary.status === "cancelled"
          ? s.yellow("⚠ cancelled")
          : s.yellow("⚠ budget exhausted");

    const parts = [
      statusBadge,
      s.dim(`${summary.steps} step${summary.steps === 1 ? "" : "s"}`),
      s.dim(`${summary.toolCallsExecuted} tool${summary.toolCallsExecuted === 1 ? "" : "s"}`)
    ];
    if (summary.usage) {
      parts.push(s.dim(`${summary.usage.totalTokens} tokens`));
    }
    parts.push(s.dim(`${elapsedSec}s`));
    return `  ${parts.join(s.gray(" · "))}`;
  }

  private writeBoxBanner(info: BannerInfo): void {
    const s = this.style;
    const w = Math.max(54, Math.min(82, this.getCols() - 2));
    const inner = w - 4;
    const titleSegment = `${s.accent("◆")} ${s.bold("LinCode")} ${s.dim(`v${APP_VERSION} · Interactive CLI`)}`;
    const topFill = Math.max(2, w - 5 - displayWidth(titleSegment));
    const topBorder = `${s.gray("╭─")} ${titleSegment} ${s.gray("─".repeat(topFill) + "╮")}`;

    const toolsText = info.toolNames.length > 0 ? info.toolNames.join(", ") : "(无)";
    const rows = [
      `${s.dim("Model   ")} ${s.cyan(info.modelName)}`,
      `${s.dim("CWD     ")} ${info.cwd}`,
      `${s.dim("Tools   ")} ${toolsText}`,
      `${s.dim("Session ")} ${info.sessionCount} messages`,
      `${s.dim("Commands")} ${s.cyan("/help")}  ${s.cyan("/tools")}  ${s.cyan("/clear")}  ${s.cyan("/exit")}  ${s.gray("· Ctrl+C cancel")}`
    ];

    const lines = [topBorder];
    for (const row of rows) {
      const padded = padDisplayEnd(truncateStyled(row, inner), inner);
      lines.push(`${s.gray("│")} ${padded} ${s.gray("│")}`);
    }
    lines.push(s.gray(`╰${"─".repeat(w - 2)}╯`));
    this.out.write(lines.join("\n") + "\n\n");
  }
}

function summarizeSessionTitle(rawInput: string): string {
  const normalized = rawInput.replace(/\s+/g, " ").trim();
  if (normalized === "") {
    return "New Session";
  }
  return truncateByDisplayWidth(normalized, 40);
}

function truncateByDisplayWidth(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  let acc = "";
  let w = 0;
  for (const ch of text) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 3) {
      return `${acc}...`;
    }
    acc += ch;
    w += cw;
  }
  return acc;
}

function formatArgsPreview(rawArguments?: string): string {
  if (!rawArguments) {
    return "";
  }
  const compact = rawArguments.replace(/\s+/g, " ").trim();
  if (compact === "{}" || compact === "") {
    return "";
  }
  return compact.length > 56 ? `${compact.slice(0, 53)}...` : compact;
}

function truncatePlain(text: string, maxWidth: number): string {
  if (text.length <= maxWidth) {
    return text;
  }
  return `...${text.slice(-(maxWidth - 3))}`;
}

function sliceTailByWidth(text: string, maxWidth: number): string {
  const chars = [...text];
  let acc = "";
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const cw = displayWidth(ch);
    if (w + cw > maxWidth) {
      break;
    }
    acc = ch + acc;
    w += cw;
  }
  return acc;
}

function truncateStyled(text: string, maxWidth: number): string {
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  let acc = "";
  let w = 0;
  let inEscape = false;
  for (const ch of text) {
    if (ch === "\x1b") {
      inEscape = true;
      acc += ch;
      continue;
    }
    if (inEscape) {
      acc += ch;
      if (ch === "m") {
        inEscape = false;
      }
      continue;
    }
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 3) {
      return acc + "...\x1b[0m";
    }
    acc += ch;
    w += cw;
  }
  return acc;
}
