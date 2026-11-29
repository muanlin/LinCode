/**
 * LinCode Official Plugin (cli-tui) - 全屏独立交互终端渲染器
 *
 * 参考 OpenCode CLI 与 Claude Code CLI 的终端界面架构：
 * - TTY 模式下进入备用屏幕缓冲区 (Alternate Screen Buffer)，拥有独立全屏视口
 * - 顶部状态栏 + 中部可滚动对话流 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell / 终端现场
 * - 非 TTY 模式下自动降级为线性输出，保证测试与管道场景可用
 */

import type { ModelUsage } from "../../contracts/model.ts";
import {
  ANSI_CLEAR_SCREEN,
  ANSI_ENTER_ALT_SCREEN,
  ANSI_EXIT_ALT_SCREEN,
  ANSI_HIDE_CURSOR,
  ANSI_SHOW_CURSOR,
  createAnsiStyle,
  displayWidth,
  moveTo,
  padDisplayEnd,
  setTerminalTitle,
  wrapDisplayLines,
  type AnsiStyle
} from "./ansi.ts";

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
}

export interface TurnSummary {
  status: "completed" | "budget_exhausted" | "cancelled";
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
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
    this.out.write(ANSI_ENTER_ALT_SCREEN + setTerminalTitle("LinCode"));
  }

  exitAltScreen(): void {
    this.stopSpinner();
    if (!this.altScreenActive) {
      return;
    }
    this.altScreenActive = false;
    this.out.write(ANSI_SHOW_CURSOR + setTerminalTitle("") + ANSI_EXIT_ALT_SCREEN);
  }

  renderBanner(info: BannerInfo): void {
    this.bannerInfo = info;
    if (!this.out.isTTY) {
      this.writeBoxBanner(info);
      return;
    }
    this.renderViewport();
  }

  setInputState(text: string, cursor: number): void {
    this.inputText = text;
    this.inputCursor = Math.max(0, Math.min(text.length, cursor));
    if (this.out.isTTY) {
      this.renderViewport();
    }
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

    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      this.out.write(this.formatTurnSummaryLine(summary, elapsedSec) + "\n\n");
      return;
    }

    this.hasStreamedTextInSegment = false;
    this.entries.push({ kind: "turn_summary", summary, elapsedSec });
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
      const subtitle = `${s.blue("/help")} ${s.dim("for commands · v1.1.0")}`;

      // 总高度：logo(4) + gap(1) + subtitle(1) + gap(2) + card(5) + hint(1) = 14 行
      const totalH = 14;
      const startRow = Math.max(2, Math.floor((rows - 2 - totalH) / 2));

      for (let i = 0; i < logoLines.length; i++) {
        const line = logoLines[i]!;
        const pad = Math.max(1, Math.floor((cols - displayWidth(line)) / 2) + 1);
        frameParts.push(moveTo(startRow + i, pad) + line);
      }

      const subPad = Math.max(1, Math.floor((cols - displayWidth(subtitle)) / 2) + 1);
      frameParts.push(moveTo(startRow + 5, subPad) + subtitle);

      const cardTop = startRow + 8;
      const { cardLines, cursorColOffset } = this.buildInputCardLines(
        cardW,
        this.bannerInfo,
        'Ask anything... "帮我计算 2+3"'
      );
      for (let i = 0; i < cardLines.length; i++) {
        frameParts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
      }

      const hintRow = cardTop + cardLines.length;
      const cwdText = s.dim(truncatePlain(this.bannerInfo.cwd, Math.max(14, cardW - 30)));
      const keysText = `${s.brightWhite("PgUp/PgDn")} ${s.dim("scroll")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
      const hintGap = Math.max(1, cardW - displayWidth(cwdText) - displayWidth(keysText));
      frameParts.push(moveTo(hintRow, cardLeft) + cwdText + " ".repeat(hintGap) + keysText);

      // 底部角落状态栏（留出 1 行底边距与左右边距，对齐 OpenCode 风格）
      const footerRow = Math.max(hintRow + 2, rows - 1);
      const footerLeft = `${s.green("●")} ${s.dim(`${this.bannerInfo.toolNames.length} tools loaded`)} ${s.gray("/tools")}`;
      const footerRight = s.dim("1.1.0");
      const footerGap = Math.max(1, cols - displayWidth(footerLeft) - displayWidth(footerRight) - 6);
      frameParts.push(moveTo(footerRow, 4) + footerLeft + " ".repeat(footerGap) + footerRight);

      if (!this.isBusy) {
        frameParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
      }

      this.out.write(frameParts.join(""));
      return;
    }

    // 对话模式：顶部会话标题栏（无分割线，留白 1 行）+ 中部可滚动对话区 + 底部固定 4 行输入卡 + 1 行间距 + 状态栏
    const headerRows = 2;
    const footerRows = 6; // card(4) + gap(1) + status(1)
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

    // 底部固定输入卡片
    const cardW = Math.max(40, cols - 4);
    const cardLeft = 3;
    const cardTop = rows - 5;
    const { cardLines, cursorColOffset } = this.buildInputCardLines(
      cardW,
      this.bannerInfo,
      "Ask anything... (/help 查看命令)"
    );
    for (let i = 0; i < cardLines.length; i++) {
      frameParts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
    }

    // 最底行状态栏（上方留 1 行黑色间距）
    const cwd = this.bannerInfo?.cwd ?? process.cwd();
    const statusLeft = s.dim(truncatePlain(cwd, Math.max(14, cols - 42)));
    const scrollHint =
      this.scrollOffset > 0 ? `${s.yellow(`↑${this.scrollOffset}`)} · ` : "";
    const tokenText = this.lastTokens > 0 ? `${this.lastTokens} tokens · ` : "";
    const statusRight = s.dim(
      `${scrollHint}${tokenText}PgUp/PgDn scroll · ctrl+c ${this.isBusy ? "cancel" : "exit"}`
    );
    const statusGap = Math.max(1, cols - displayWidth(statusLeft) - displayWidth(statusRight) - 4);
    frameParts.push(moveTo(rows, 3) + statusLeft + " ".repeat(statusGap) + statusRight);

    if (!this.isBusy) {
      frameParts.push(moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
    }

    this.out.write(frameParts.join(""));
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

    const modelName = info?.modelName ?? "LinCode";
    const toolCount = info?.toolNames.length ?? 0;
    const metaContent = ` ${s.blue("Agent")} ${s.gray("·")} ${s.brightWhite(modelName)} ${s.gray("·")} ${s.accent(`${toolCount} tools`)}`;

    return {
      cardLines: [
        s.cardHalfTop(innerWidth),
        s.cardRow("38;5;75", row2Content, innerWidth),
        s.cardRow("38;5;75", "", innerWidth),
        s.cardRow("38;5;75", metaContent, innerWidth),
        s.cardHalfBottom(innerWidth)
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
          lines.push(s.cardHalfTop(panelInner));
          for (const wLine of wrapped) {
            lines.push(s.cardRow("38;5;75", ` ${s.brightWhite(wLine)}`, panelInner));
          }
          lines.push(s.cardHalfBottom(panelInner));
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
    const statusBadge =
      summary.status === "completed"
        ? s.green("✓ completed")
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
    const titleSegment = `${s.accent("◆")} ${s.bold("LinCode")} ${s.dim("v1.1 · Interactive CLI")}`;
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
