/**
 * LinCode Official Plugin (cli-tui) - 全屏独立交互终端渲染器
 *
 * 终端界面行为：
 * - TTY 模式下进入备用屏幕缓冲区 (Alternate Screen Buffer)，拥有独立全屏视口
 * - 顶部状态栏 + 中部可滚动对话流 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell / 终端现场
 * - 非 TTY 模式下自动降级为线性输出，保证测试与管道场景可用
 */

import type { ChatMessage, ThinkingLevel } from "../../contracts/model.ts";
import type {
  DialogOption,
  FileChangeDiffRecord,
  PermissionPolicyMode,
  RuntimeMode,
  TaskPlanSnapshot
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
  ANSI_SYNC_END,
  ANSI_SYNC_START,
  BUILD_THEME_COLOR,
  PLAN_THEME_COLOR,
  createAnsiStyle,
  displayWidth,
  moveTo,
  setTerminalTitle,
  type AnsiStyle
} from "./ansi.ts";
import type { SlashCommandItem } from "./commands.ts";
import type { StagedAttachmentView } from "./image-paste.ts";
import {
  BUSY_TICK_MS,
  PERMISSION_MENU_OPTIONS,
  PULSE_GLYPHS,
  computePulseLevels,
  formatArgsPreview,
  formatModelDisplayName,
  sliceTailByWidth,
  truncateByDisplayWidth,
  truncatePlain,
  type BannerInfo,
  type HitTestResult,
  type InputHitbox,
  type ModalHitbox,
  type ModalRenderState,
  type PermPopupHitbox,
  type PermissionMenuOption,
  type PopupHitbox,
  type PromptDockHitbox,
  type PromptDockState,
  type SidebarHitbox,
  type TranscriptEntry,
  type TranscriptReasoningHitbox,
  type TranscriptToolGroupHitbox,
  type TranscriptToolHitbox,
  type TuiBrand,
  type TuiOutput,
  type TurnStatsSnapshot,
  type TurnSummary
} from "./renderer-types.ts";
import { renderRightSidebar, type SubagentSidebarSnapshot } from "./render-sidebar.ts";
import {
  renderCenteredModal,
  renderPermissionPopup,
  renderSlashPopup
} from "./render-modal.ts";
import {
  highlightStyledLineByDisplayCols,
  slicePlainTextByDisplayCols
} from "./clipboard.ts";
import {
  buildBigLogoLines,
  buildBoxBannerText,
  buildInputCardLines,
  buildTranscriptLinesWithMeta,
  formatTurnSummaryLine,
  isToolEntryExpandable,
  isToolGroupCollapsed,
  summarizeSessionTitle
} from "./render-transcript.ts";

export {
  PERMISSION_MENU_OPTIONS,
  formatModelDisplayName,
  type BannerInfo,
  type HitTestResult,
  type ModalRenderState,
  type PermissionMenuOption,
  type TuiOutput,
  type TurnSummary
} from "./renderer-types.ts";

export class TuiRenderer {
  private readonly out: TuiOutput;
  readonly style: AnsiStyle;
  private altScreenActive = false;
  private bannerInfo: BannerInfo | undefined;
  private sessionTitle = "";
  private readonly entries: TranscriptEntry[] = [];
  // 用户向上滚动后固定窗口顶部行号，追加流式内容时仍停在原位置。
  private transcriptTop: number | undefined;
  private lastTranscriptStart = 0;
  private lastTranscriptMaxStart = 0;
  private inputText = "";
  private multiline = false;
  private inputCursor = 0; // 字符索引 (code units)
  private inputSelection: { start: number; end: number } | undefined;
  private lastRenderedTranscriptLines: string[] = [];
  private lastTranscriptArea:
    | { startRow: number; endRow: number; startCol: number; maxCols: number; startIdx: number }
    | undefined;
  private transcriptSelection:
    | { startLine: number; startCol: number; endLine: number; endCol: number }
    | undefined;
  private statusToast: string | undefined;
  private statusToastTimer: ReturnType<typeof setTimeout> | undefined;
  private isBusy = false;
  private busyLabel = "";
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private spinnerFrame = 0;
  private turnStartMs = 0;
  /** 当前 / 最近一次回合的整体耗时与 token 统计（侧边栏任务规划区展示） */
  private turnStats: TurnStatsSnapshot | undefined;
  private thinkingStartMs = 0;
  private currentStep = 0;
  private hasStreamedTextInSegment = false;
  private hasStreamedReasoningInSegment = false;
  private readonly toolStarts = new Map<string, number>();
  private lastTokens = 0;
  private popupItems: readonly SlashCommandItem[] = [];
  private popupSelectedIdx = 0;
  private popupScrollOffset = 0;
  private lastPopupHitbox: PopupHitbox | undefined;
  private lastPermPopupHitbox: PermPopupHitbox | undefined;
  private lastInputHitbox: InputHitbox | undefined;
  private permissionMode: PermissionPolicyMode = "ask";
  private permPopupOpen = false;
  private permPopupSelectedIdx = 0;
  private sidebarCollapsed = false;
  private taskPlan: TaskPlanSnapshot = { steps: [], updatedAt: "" };
  private subagentSummary: SubagentSidebarSnapshot | undefined;
  private fileChanges: readonly FileChangeDiffRecord[] = [];
  private selectedFileIndex = 0;
  private lastSidebarHitbox: SidebarHitbox | undefined;
  private lastTranscriptReasoningHitboxes: TranscriptReasoningHitbox[] = [];
  private lastTranscriptToolHitboxes: TranscriptToolHitbox[] = [];
  private lastTranscriptToolGroupHitboxes: TranscriptToolGroupHitbox[] = [];
  private lastJumpLatestHitbox: { row: number; left: number; right: number } | undefined;
  private promptDockState: PromptDockState | undefined;
  private lastPromptDockHitbox: PromptDockHitbox | undefined;
  private collapsedToolGroups = new Set<string>();
  private expandedToolGroups = new Set<string>();
  private fullClearPending = true;
  private lastViewportCols = 0;
  private lastViewportRows = 0;
  private prevRowContents: string[] = [];
  private modalState: ModalRenderState | undefined;
  private lastModalHitbox: ModalHitbox | undefined;
  private modalMaxScroll = 0;
  private modalBodyRows = 8;
  private stagedAttachments: readonly StagedAttachmentView[] = [];
  private welcomeNotice: { kind: "info" | "warn" | "error"; text: string } | undefined;
  readonly productName: string;
  readonly productVersion: string;
  private readonly customLogoLines: readonly string[] | undefined;

  private readonly renderLogo: ((useColor: boolean) => readonly string[] | undefined) | undefined;
  private readonly useAltScreen: boolean;

  constructor(
    out: TuiOutput,
    useColor?: boolean,
    brand: TuiBrand = {},
    renderLogo?: (useColor: boolean) => readonly string[] | undefined,
    useAltScreen = false
  ) {
    this.out = out;
    const colorEnabled = useColor ?? (out.isTTY && process.env["NO_COLOR"] === undefined);
    this.style = createAnsiStyle(colorEnabled);
    this.productName = brand.productName ?? "LinCode";
    this.productVersion = brand.productVersion ?? APP_VERSION;
    this.customLogoLines = brand.logoLines;
    this.renderLogo = renderLogo;
    this.useAltScreen = useAltScreen;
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
    this.fullClearPending = true;
    this.prevRowContents = [];
    this.out.write(ANSI_ENTER_ALT_SCREEN + "\x1b[?2004h" + ANSI_ENABLE_MOUSE + setTerminalTitle(this.productName));
  }

  exitAltScreen(): void {
    this.stopSpinner();
    if (!this.altScreenActive) {
      return;
    }
    this.altScreenActive = false;
    this.out.write("\x1b[?2004l" + ANSI_DISABLE_MOUSE + ANSI_SHOW_CURSOR + setTerminalTitle("") + ANSI_EXIT_ALT_SCREEN);
  }

  renderBanner(info: BannerInfo): void {
    this.bannerInfo = info;
    if (info.permissionMode) {
      this.permissionMode = info.permissionMode;
    }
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

  setModelName(modelName: string, thinkingLevel?: ThinkingLevel): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, modelName, thinkingLevel };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setToolNames(toolNames: readonly string[]): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, toolNames: [...toolNames] };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setPermissionMode(mode: PermissionPolicyMode): void {
    this.permissionMode = mode;
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, permissionMode: mode };
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  getPermissionMode(): PermissionPolicyMode {
    return this.permissionMode;
  }

  setPermissionPopupState(open: boolean, selectedIndex = 0): void {
    this.permPopupOpen = open;
    this.permPopupSelectedIdx = Math.max(
      0,
      Math.min(PERMISSION_MENU_OPTIONS.length - 1, selectedIndex)
    );
    if (!open) {
      this.lastPermPopupHitbox = undefined;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  toggleSidebar(): boolean {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    if (this.out.isTTY) {
      this.renderViewport();
    }
    return !this.sidebarCollapsed;
  }

  isSidebarVisible(): boolean {
    return this.entries.length > 0 && !this.sidebarCollapsed && this.getCols() >= 96;
  }

  getSidebarWidth(): number {
    if (!this.isSidebarVisible()) {
      return 0;
    }
    const cols = this.getCols();
    return Math.max(32, Math.min(42, Math.floor(cols * 0.3)));
  }

  setTaskPlanData(plan: TaskPlanSnapshot, fileChanges: readonly FileChangeDiffRecord[]): void {
    const prevLen = this.fileChanges.length;
    this.taskPlan = plan;
    this.fileChanges = fileChanges;
    if (fileChanges.length === 0) {
      this.selectedFileIndex = 0;
    } else if (fileChanges.length > prevLen) {
      // 有新文件变更时自动聚焦最新一项（倒序列表索引 0）
      this.selectedFileIndex = 0;
    } else {
      this.selectedFileIndex = Math.max(
        0,
        Math.min(fileChanges.length - 1, this.selectedFileIndex)
      );
    }
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  setSubagentSummary(summary: SubagentSidebarSnapshot | undefined): void {
    this.subagentSummary = summary;
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  getOrderedFileChanges(): readonly FileChangeDiffRecord[] {
    return [...this.fileChanges].reverse();
  }

  selectSidebarFile(index: number): void {
    if (this.fileChanges.length === 0) {
      this.selectedFileIndex = 0;
      return;
    }
    this.selectedFileIndex = Math.max(
      0,
      Math.min(this.fileChanges.length - 1, index)
    );
    if (this.out.isTTY && this.entries.length > 0) {
      this.renderViewport();
    }
  }

  getSelectedFileIndex(): number {
    return this.selectedFileIndex;
  }

  getSelectedFileChange(): FileChangeDiffRecord | undefined {
    const ordered = this.getOrderedFileChanges();
    return ordered[this.selectedFileIndex];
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

  setInputState(
    text: string,
    cursor: number,
    multiline = false,
    selection?: { start: number; end: number }
  ): void {
    this.multiline = multiline;
    this.inputText = text;
    this.inputCursor = Math.max(0, Math.min(text.length, cursor));
    this.inputSelection =
      selection && selection.end > selection.start
        ? {
            start: Math.max(0, Math.min(text.length, selection.start)),
            end: Math.max(0, Math.min(text.length, selection.end))
          }
        : undefined;
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  setStagedAttachments(items: readonly StagedAttachmentView[]): void {
    this.stagedAttachments = items;
    if (this.out.isTTY) {
      this.fullClearPending = true;
      this.renderViewport();
    }
  }

  hitTestInputCursor(x: number, y: number): number | undefined {
    const input = this.lastInputHitbox;
    if (!input || input.inputRows.length === 0) {
      return undefined;
    }
    const targetCol = Math.max(0, x - input.textStartCol);
    const row =
      input.inputRows[
        Math.max(0, Math.min(y - input.top - input.inputRowStartOffset, input.inputRows.length - 1))
      ];
    let widthAcc = 0;
    let cursorIndex = row?.start ?? 0;
    for (const ch of row?.text ?? "") {
      const cw = ch === "\t" ? 2 : displayWidth(ch);
      if (widthAcc + cw / 2 > targetCol) {
        break;
      }
      widthAcc += cw;
      cursorIndex += ch.length;
    }
    return cursorIndex;
  }

  hitTestTranscriptPoint(x: number, y: number): { line: number; col: number } | undefined {
    const area = this.lastTranscriptArea;
    if (!area || this.lastRenderedTranscriptLines.length === 0) {
      return undefined;
    }
    if (y < area.startRow || y > area.endRow || x < 1 || x > area.startCol + area.maxCols) {
      return undefined;
    }
    const absLine = Math.max(
      0,
      Math.min(this.lastRenderedTranscriptLines.length - 1, area.startIdx + (y - area.startRow))
    );
    const col = Math.max(0, Math.min(area.maxCols, x - area.startCol));
    return { line: absLine, col };
  }

  setTranscriptSelection(
    anchor: { line: number; col: number },
    focus: { line: number; col: number }
  ): void {
    const forward =
      anchor.line < focus.line || (anchor.line === focus.line && anchor.col <= focus.col);
    const start = forward ? anchor : focus;
    const end = forward ? focus : anchor;
    if (start.line === end.line && start.col === end.col) {
      this.clearTranscriptSelection();
      return;
    }
    this.transcriptSelection = {
      startLine: start.line,
      startCol: start.col,
      endLine: end.line,
      endCol: end.col
    };
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  hasTranscriptSelection(): boolean {
    return this.transcriptSelection !== undefined;
  }

  clearTranscriptSelection(): boolean {
    if (!this.transcriptSelection) {
      return false;
    }
    this.transcriptSelection = undefined;
    if (this.out.isTTY) {
      this.renderViewport();
    }
    return true;
  }

  getSelectedTranscriptText(): string {
    const sel = this.transcriptSelection;
    if (!sel || this.lastRenderedTranscriptLines.length === 0) {
      return "";
    }
    const parts: string[] = [];
    const lastIdx = Math.min(sel.endLine, this.lastRenderedTranscriptLines.length - 1);
    for (let lineIdx = Math.max(0, sel.startLine); lineIdx <= lastIdx; lineIdx++) {
      const styled = this.lastRenderedTranscriptLines[lineIdx] ?? "";
      const lineWidth = Math.max(1, displayWidth(styled));
      const cStart = lineIdx === sel.startLine ? sel.startCol : 0;
      const cEnd = lineIdx === sel.endLine ? sel.endCol : lineWidth;
      parts.push(slicePlainTextByDisplayCols(styled, cStart, cEnd).trimEnd());
    }
    return parts.join("\n").replace(/\n+$/, "");
  }

  showStatusToast(message: string, durationMs = 2200): void {
    this.statusToast = message;
    if (this.statusToastTimer) {
      clearTimeout(this.statusToastTimer);
      this.statusToastTimer = undefined;
    }
    if (durationMs > 0) {
      this.statusToastTimer = setTimeout(() => {
        this.statusToast = undefined;
        this.statusToastTimer = undefined;
        if (this.out.isTTY) {
          this.renderViewport();
        }
      }, durationMs);
      this.statusToastTimer.unref?.();
    }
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

  setPromptDockState(state?: PromptDockState): void {
    this.promptDockState = state;
    if (!state) {
      this.lastPromptDockHitbox = undefined;
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  getPromptDockState(): PromptDockState | undefined {
    return this.promptDockState;
  }

  getModalMaxScroll(): number {
    return this.modalMaxScroll;
  }

  getModalBodyRows(): number {
    return this.modalBodyRows;
  }

  getLastTokens(): number {
    return this.lastTokens;
  }

  loadSessionMessages(
    messages: readonly ChatMessage[],
    sessionId?: string,
    restoredTokens = 0
  ): void {
    this.stopSpinner();
    this.welcomeNotice = undefined;
    this.entries.length = 0;
    this.transcriptTop = undefined;
    const computedTokens =
      restoredTokens > 0
        ? restoredTokens
        : messages.reduce((sum, m) => sum + (m.usage?.totalTokens ?? 0), 0);
    this.lastTokens = Math.max(0, computedTokens);
    this.turnStats = undefined;
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.hasStreamedReasoningInSegment = false;
    this.selectedFileIndex = 0;
    this.collapsedToolGroups.clear();
    this.expandedToolGroups.clear();
    this.sessionTitle = sessionId ? `Session: ${sessionId}` : "";

    const toolEntriesById = new Map<string, Extract<TranscriptEntry, { kind: "tool" }>>();

    for (const msg of messages) {
      if (msg.role === "user") {
        if (this.sessionTitle === "" || this.sessionTitle.startsWith("Session: ")) {
          this.sessionTitle = summarizeSessionTitle(msg.content);
        }
        this.entries.push({ kind: "user", text: msg.content });
      } else if (msg.role === "assistant") {
        if (msg.reasoningContent?.trim()) {
          this.entries.push({ kind: "reasoning", step: 0, text: msg.reasoningContent });
        }
        if (msg.content.trim() !== "") {
          this.entries.push({ kind: "assistant", text: msg.content });
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          for (const tc of msg.toolCalls) {
            const toolEntry: Extract<TranscriptEntry, { kind: "tool" }> = {
              kind: "tool",
              callId: tc.id,
              name: tc.name,
              argsPreview: formatArgsPreview(tc.rawArguments),
              rawArguments: tc.rawArguments,
              status: "ok",
              resultPreview: "done",
              collapsed: true
            };
            toolEntriesById.set(tc.id, toolEntry);
            this.entries.push(toolEntry);
          }
        }
      } else if (msg.role === "tool" && msg.toolCallId) {
        const entry = toolEntriesById.get(msg.toolCallId);
        if (entry) {
          const compact = msg.content.replace(/\r?\n/g, " ⏎ ").trim();
          entry.resultPreview =
            compact.length > 72 ? `${compact.slice(0, 69)}...` : compact || "done";
          entry.fullOutput = msg.content;
          // 优先使用已保存的状态与耗时，旧记录按结果前缀推断状态。
          if (msg.toolStatus === "completed" || msg.toolStatus === "error" || msg.toolStatus === "cancelled") {
            entry.status = msg.toolStatus === "completed" ? "ok" : "error";
          } else if (msg.content.startsWith("错误:") || msg.content.startsWith("[恢复提示]")) {
            entry.status = "error";
          }
          if (msg.time && typeof msg.time.start === "number" && typeof msg.time.end === "number") {
            entry.elapsedMs = Math.max(0, msg.time.end - msg.time.start);
          }
        }
      }
    }

    if (this.altScreenActive) {
      this.out.write(setTerminalTitle(this.sessionTitle ? `${this.productName} · ${this.sessionTitle}` : this.productName));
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

    const permPopup = this.lastPermPopupHitbox;
    if (
      permPopup &&
      x >= permPopup.left &&
      x < permPopup.left + permPopup.width &&
      y >= permPopup.top &&
      y < permPopup.top + permPopup.height
    ) {
      const relRow = y - permPopup.itemStartRow;
      if (relRow >= 0) {
        const index = Math.floor(relRow / permPopup.rowsPerItem);
        const opt = permPopup.options[index];
        if (opt) {
          return { target: "perm_item", index, mode: opt.mode };
        }
      }
      return { target: "perm_box" };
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

    const dock = this.lastPromptDockHitbox;
    if (
      dock &&
      x >= dock.left &&
      x < dock.left + dock.width &&
      y >= dock.top &&
      y < dock.top + dock.height
    ) {
      const optHit = dock.optionRows.find((r) => r.row === y);
      if (optHit) {
        return { target: "prompt_dock_item", index: optHit.index };
      }
      return { target: "prompt_dock_box" };
    }

    const input = this.lastInputHitbox;
    if (
      input &&
      x >= input.left &&
      x < input.left + input.width &&
      y >= input.top &&
      y < input.top + input.height
    ) {
      if (input.attachmentChips) {
        for (const chip of input.attachmentChips) {
          if (y === chip.row && x >= chip.left && x <= chip.right) {
            if (x >= chip.removeLeft && x <= chip.removeRight) {
              return { target: "input_attachment_remove", index: chip.index };
            }
            return { target: "input_attachment_preview", index: chip.index };
          }
        }
      }
      if (
        input.permRow !== undefined &&
        input.permLeft !== undefined &&
        input.permRight !== undefined &&
        y === input.permRow &&
        x >= input.permLeft &&
        x <= input.permRight
      ) {
        return { target: "input_permission" };
      }
      if (
        input.thinkingRow !== undefined &&
        input.thinkingLeft !== undefined &&
        input.thinkingRight !== undefined &&
        y === input.thinkingRow &&
        x >= input.thinkingLeft &&
        x <= input.thinkingRight
      ) {
        return { target: "input_thinking" };
      }
      const targetCol = Math.max(0, x - input.textStartCol);
      let widthAcc = 0;
      const row =
        input.inputRows[
          Math.max(0, Math.min(y - input.top - input.inputRowStartOffset, input.inputRows.length - 1))
        ];
      let cursorIndex = row?.start ?? 0;
      for (const ch of row?.text ?? "") {
        const cw = ch === "\t" ? 2 : displayWidth(ch);
        if (widthAcc + cw / 2 > targetCol) {
          break;
        }
        widthAcc += cw;
        cursorIndex += ch.length;
      }
      return { target: "input", cursorIndex };
    }

    const sidebar = this.lastSidebarHitbox;
    if (
      sidebar &&
      x >= sidebar.left &&
      x < sidebar.left + sidebar.width &&
      y >= sidebar.top &&
      y < sidebar.top + sidebar.height
    ) {
      const fileHit = sidebar.fileRows.find((f) => f.row === y);
      if (fileHit) {
        return { target: "sidebar_file", index: fileHit.index, path: fileHit.path };
      }
      if (
        sidebar.diffStartRow !== undefined &&
        sidebar.diffEndRow !== undefined &&
        y >= sidebar.diffStartRow &&
        y <= sidebar.diffEndRow
      ) {
        return { target: "sidebar_diff" };
      }
      return { target: "sidebar_box" };
    }

    for (const header of this.lastTranscriptReasoningHitboxes) {
      if (y === header.row && x >= header.left && x <= header.right) {
        return { target: "transcript_reasoning", entryIndex: header.entryIndex };
      }
    }

    for (const groupHit of this.lastTranscriptToolGroupHitboxes) {
      if (
        y === groupHit.row &&
        x >= groupHit.left &&
        x <= groupHit.right
      ) {
        return { target: "transcript_tool_group", groupId: groupHit.groupId };
      }
    }

    for (const toolHit of this.lastTranscriptToolHitboxes) {
      if (
        y >= toolHit.startRow &&
        y <= toolHit.endRow &&
        x >= toolHit.left &&
        x <= toolHit.right
      ) {
        return { target: "transcript_tool", callId: toolHit.callId };
      }
    }

    if (
      this.lastJumpLatestHitbox &&
      y === this.lastJumpLatestHitbox.row &&
      x >= this.lastJumpLatestHitbox.left &&
      x <= this.lastJumpLatestHitbox.right
    ) {
      return { target: "jump_latest" };
    }

    return { target: "outside" };
  }

  scrollBy(deltaLines: number): void {
    if (!this.out.isTTY) {
      return;
    }
    const start = Math.max(0, this.lastTranscriptStart - deltaLines);
    this.transcriptTop = start < this.lastTranscriptMaxStart ? start : undefined;
    this.renderViewport();
  }

  scrollToLatest(): void {
    if (!this.out.isTTY || this.transcriptTop === undefined) {
      return;
    }
    this.transcriptTop = undefined;
    this.renderViewport();
  }

  toggleReasoning(entryIndex: number): void {
    const entry = this.entries[entryIndex];
    if (entry?.kind !== "reasoning") return;
    if (entry.collapsed) this.transcriptTop = this.lastTranscriptStart;
    entry.collapsed = !entry.collapsed;
    this.renderViewport();
  }

  appendUserMessage(
    text: string,
    meta?: { imageBadges?: readonly string[] }
  ): void {
    if (this.sessionTitle === "") {
      this.sessionTitle = summarizeSessionTitle(text || meta?.imageBadges?.[0] || "Image");
      if (this.altScreenActive) {
        this.out.write(setTerminalTitle(`${this.productName} · ${this.sessionTitle}`));
      }
    }
    this.entries.push({
      kind: "user",
      text,
      imageBadges: meta?.imageBadges
    });
    this.transcriptTop = undefined;
    if (!this.out.isTTY) {
      const badgePrefix =
        meta?.imageBadges && meta.imageBadges.length > 0 ? `[${meta.imageBadges.join(", ")}] ` : "";
      this.out.write(`${this.style.accent("❯")} ${badgePrefix}${text}\n`);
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
    this.hasStreamedReasoningInSegment = false;
    this.turnStats = { startMs: this.turnStartMs, tokens: 0, status: "running" };
    this.isBusy = true;
    this.currentStep = 1;
    this.busyLabel = "Thinking...";
    this.welcomeNotice = undefined;
    this.hasStreamedTextInSegment = false;
    this.toolStarts.clear();
    this.transcriptTop = undefined;
    if (this.out.isTTY) {
      this.renderViewport();
      this.startBusyTicker();
    }
  }

  /**
   * 回合级忙碌动画时钟：从 beginTurn 持续到回合结束，覆盖思考、流式输出与工具执行全程，
   * 统一驱动底部律动方块、思考转圈与侧边栏实时耗时。unref 避免阻止进程退出。
   */
  private startBusyTicker(): void {
    if (this.spinnerTimer !== undefined || !this.out.isTTY) {
      return;
    }
    this.spinnerTimer = setInterval(() => {
      if (!this.isBusy) {
        this.stopSpinner();
        return;
      }
      this.spinnerFrame += 1;
      this.renderViewport(true);
    }, BUSY_TICK_MS);
    this.spinnerTimer.unref?.();
  }

  /** 单步模型调用结束：累加本回合 token 并记录消息语义阶段 */
  onStepEnd(
    usage?: { totalTokens: number } | undefined,
    phase?: "commentary" | "final_answer" | undefined
  ): void {
    if (usage && this.turnStats && this.turnStats.status === "running") {
      this.turnStats.tokens += Math.max(0, usage.totalTokens);
    }
    if (phase && this.out.isTTY) {
      for (let i = this.entries.length - 1; i >= 0; i--) {
        const entry = this.entries[i];
        if (entry?.kind === "assistant") {
          entry.phase = phase;
          this.renderViewport(true);
          break;
        }
      }
    }
  }

  /**
   * 回合收口兜底：若回合因异常/取消未触发 onTurnEnd 而仍处于忙碌态，
   * 停止动画并冻结耗时统计，防止律动方块与计时无限运行。
   */
  settleTurn(): void {
    if (!this.isBusy) {
      return;
    }
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    this.busyLabel = "";
    this.freezeTurnStats("cancelled");
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  private freezeTurnStats(status: TurnStatsSnapshot["status"], tokens?: number): void {
    if (!this.turnStats || this.turnStats.status !== "running") {
      return;
    }
    this.turnStats.endMs = Date.now();
    this.turnStats.status = status;
    if (tokens !== undefined) {
      this.turnStats.tokens = Math.max(0, tokens);
    }
  }

  startThinking(step: number): void {
    this.currentStep = step;
    if (step === 1 && this.turnStartMs > 0) {
      this.thinkingStartMs = this.turnStartMs;
    } else {
      this.thinkingStartMs = Date.now();
    }
    this.hasStreamedTextInSegment = false;
    this.hasStreamedReasoningInSegment = false;
    this.busyLabel = step > 1 ? `Thinking (step ${step})...` : "Thinking...";

    if (!this.out.isTTY) {
      this.out.write(this.style.dim(`… Step ${step} thinking\n`));
      return;
    }

    this.removeThinkingEntry();
    this.entries.push({ kind: "thinking", step });
    this.renderViewport();
    // 兼容未调用 beginTurn 的直接思考场景；正常回合中时钟已运行，此处为幂等调用
    if (this.isBusy) {
      this.startBusyTicker();
    }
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
    this.removeThinkingEntry();
    this.busyLabel = "Streaming...";
    if (!this.out.isTTY && this.hasStreamedReasoningInSegment) {
      this.out.write("\n");
      this.hasStreamedReasoningInSegment = false;
    }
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
    this.renderViewport();
  }

  onReasoningDelta(delta: string, step: number): void {
    if (delta === "") {
      return;
    }
    this.removeThinkingEntry();
    this.busyLabel = "Thinking...";

    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      if (!this.hasStreamedReasoningInSegment) {
        this.out.write(`${this.style.dim(`◇ 思考过程 · Step ${step}\n`)}`);
        this.hasStreamedReasoningInSegment = true;
      }
      this.out.write(delta);
      return;
    }

    const last = this.entries.at(-1);
    if (last?.kind === "reasoning" && last.step === step) {
      last.text += delta;
    } else {
      this.entries.push({ kind: "reasoning", step, text: delta });
    }
    this.renderViewport();
  }

  onToolStart(
    callId: string,
    name: string,
    rawArguments?: string,
    display?: { title?: string; subtitle?: string }
  ): void {
    this.removeThinkingEntry();
    const displayTitle = display?.title?.trim() || undefined;
    const displaySubtitle = display?.subtitle?.trim() || undefined;
    this.busyLabel = `Running ${displayTitle ?? name}...`;
    if (
      !this.out.isTTY &&
      (this.hasStreamedTextInSegment || this.hasStreamedReasoningInSegment)
    ) {
      this.out.write("\n");
    }
    this.hasStreamedTextInSegment = false;
    this.hasStreamedReasoningInSegment = false;
    this.toolStarts.set(callId, Date.now());
    const argsPreview = formatArgsPreview(rawArguments);

    if (!this.out.isTTY) {
      const label = displayTitle ?? name;
      const tail = displaySubtitle ?? argsPreview;
      const header = tail
        ? `${this.style.cyan(label)}${this.style.dim(`(${tail})`)}`
        : this.style.cyan(label);
      this.out.write(`  ${this.style.gray("╭─")} ${this.style.cyan("⚙")} ${header}\n`);
      return;
    }

    this.entries.push({
      kind: "tool",
      callId,
      name,
      argsPreview,
      rawArguments,
      ...(displayTitle ? { displayTitle } : {}),
      ...(displaySubtitle ? { displaySubtitle } : {}),
      status: "running"
    });
    this.renderViewport();
  }

  onToolProgress(
    callId: string,
    stage: string | undefined,
    message: string,
    percent?: number
  ): void {
    const cleanMsg = message.replace(/\s+/g, " ").trim();
    if (!cleanMsg) return;
    const pct = typeof percent === "number" && Number.isFinite(percent) ? ` (${Math.round(percent)}%)` : "";
    const text = `${stage ? `[${stage}] ` : ""}${cleanMsg}${pct}`;
    this.busyLabel = text;
    if (!this.out.isTTY) {
      return;
    }
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry && entry.kind === "tool" && entry.callId === callId && entry.status === "running") {
        entry.progressText = text;
        this.renderViewport(true);
        break;
      }
    }
  }

  onToolEnd(
    callId: string,
    name: string,
    ok: boolean,
    outputPreview?: string,
    fullOutput?: string,
    errorSummary?: string,
    display?: { summary?: string }
  ): void {
    const startMs = this.toolStarts.get(callId);
    this.toolStarts.delete(callId);
    const elapsedMs = startMs !== undefined ? Date.now() - startMs : undefined;
    const rawFull = fullOutput ?? outputPreview ?? "";
    const preferredErr = !ok ? (errorSummary?.trim() || display?.summary?.trim()) : undefined;
    const compact = (preferredErr ?? outputPreview ?? rawFull).replace(/\r?\n/g, " ⏎ ").trim();
    const preview =
      compact.length > 72 ? `${compact.slice(0, 69)}...` : compact || (ok ? "done" : "failed");

    if (!this.out.isTTY) {
      const elapsedText = elapsedMs !== undefined ? ` ${this.style.gray(`(${elapsedMs}ms)`)}` : "";
      const icon = ok ? this.style.green("✓") : this.style.red("✗");
      const previewStyled = ok ? this.style.dim(preview) : this.style.red(preview);
      this.out.write(`  ${this.style.gray("╰─")} ${icon} ${previewStyled}${elapsedText}\n`);
      return;
    }

    let updated = false;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry && entry.kind === "tool" && entry.callId === callId) {
        entry.status = ok ? "ok" : "error";
        entry.resultPreview = preview;
        entry.fullOutput = rawFull;
        entry.progressText = undefined;
        entry.collapsed = true;
        if (elapsedMs !== undefined) {
          entry.elapsedMs = elapsedMs;
        }
        updated = true;
        break;
      }
    }
    // 兜底：若未找到对应 start，补一条记录
    if (!updated) {
      this.entries.push({
        kind: "tool",
        callId,
        name,
        argsPreview: "",
        status: ok ? "ok" : "error",
        resultPreview: preview,
        fullOutput: rawFull,
        collapsed: true,
        elapsedMs
      });
    }
    this.renderViewport();
  }

  toggleToolOutputs(): boolean {
    const expandable = this.entries.filter(
      (e): e is Extract<TranscriptEntry, { kind: "tool" }> =>
        e.kind === "tool" && isToolEntryExpandable(e)
    );
    if (expandable.length === 0) {
      return false;
    }
    const shouldExpand = expandable.some((e) => e.collapsed !== false);
    for (const entry of expandable) {
      entry.collapsed = !shouldExpand;
    }
    this.renderViewport();
    return true;
  }

  toggleToolOutputById(callId: string): boolean {
    const target = this.entries.find(
      (e): e is Extract<TranscriptEntry, { kind: "tool" }> =>
        e.kind === "tool" && e.callId === callId && isToolEntryExpandable(e)
    );
    if (!target) {
      return false;
    }
    target.collapsed = target.collapsed === false;
    this.renderViewport();
    return true;
  }

  private collectToolGroups(): Array<Array<Extract<TranscriptEntry, { kind: "tool" }>>> {
    const groups: Array<Array<Extract<TranscriptEntry, { kind: "tool" }>>> = [];
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i]!;
      if (entry.kind !== "tool") {
        continue;
      }
      const group: Array<Extract<TranscriptEntry, { kind: "tool" }>> = [entry];
      let j = i + 1;
      while (j < this.entries.length && this.entries[j]!.kind === "tool") {
        group.push(this.entries[j] as Extract<TranscriptEntry, { kind: "tool" }>);
        j += 1;
      }
      if (group.length >= 2) {
        groups.push(group);
      }
      i = j - 1;
    }
    return groups;
  }

  toggleToolGroupById(groupId: string): boolean {
    const group = this.collectToolGroups().find((g) => g[0]!.callId === groupId);
    if (!group) {
      return false;
    }
    const currentlyCollapsed = isToolGroupCollapsed(
      group,
      this.collapsedToolGroups,
      this.expandedToolGroups
    );
    if (currentlyCollapsed) {
      this.collapsedToolGroups.delete(groupId);
      this.expandedToolGroups.add(groupId);
    } else {
      this.expandedToolGroups.delete(groupId);
      this.collapsedToolGroups.add(groupId);
    }
    this.renderViewport();
    return true;
  }

  toggleToolGroups(): boolean {
    const groups = this.collectToolGroups();
    if (groups.length === 0) {
      return false;
    }
    const shouldExpand = groups.some((g) =>
      isToolGroupCollapsed(g, this.collapsedToolGroups, this.expandedToolGroups)
    );
    for (const g of groups) {
      const groupId = g[0]!.callId;
      if (shouldExpand) {
        this.collapsedToolGroups.delete(groupId);
        this.expandedToolGroups.add(groupId);
      } else {
        this.expandedToolGroups.delete(groupId);
        this.collapsedToolGroups.add(groupId);
      }
    }
    this.renderViewport();
    return true;
  }

  onTurnEnd(summary: TurnSummary): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    this.busyLabel = "";
    if (summary.usage) {
      this.lastTokens += summary.usage.totalTokens;
    }
    this.freezeTurnStats(
      summary.status === "error" || summary.status === "blocked" ? "failed" : summary.status,
      summary.usage?.totalTokens
    );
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
      if (this.hasStreamedReasoningInSegment) {
        this.out.write("\n");
        this.hasStreamedReasoningInSegment = false;
      }
      this.out.write(formatTurnSummaryLine(this.style, frozenSummary, elapsedSec) + "\n\n");
      return;
    }

    this.hasStreamedTextInSegment = false;
    this.entries.push({ kind: "turn_summary", summary: frozenSummary, elapsedSec });
    this.renderViewport();
  }

  renderInfo(message: string): void {
    if (!this.out.isTTY) {
      this.out.write(`${this.style.cyan("ℹ")} ${message}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "info", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "info", text: message });
    this.renderViewport();
  }

  renderInfoRaw(line: string): void {
    if (!this.out.isTTY) {
      this.out.write(`${line}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      const cleaned = line.replace(/\r?\n/g, " ").trim();
      if (cleaned !== "") {
        this.welcomeNotice = { kind: "info", text: cleaned };
        this.renderViewport();
      }
      return;
    }
    this.entries.push({ kind: "raw", text: line });
    this.renderViewport();
  }

  renderWarning(message: string): void {
    if (!this.out.isTTY) {
      this.out.write(`${this.style.yellow("⚠")} ${this.style.yellow(message)}\n`);
      return;
    }
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "warn", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "warning", text: message });
    this.renderViewport();
  }

  renderError(message: string): void {
    this.stopSpinner();
    this.removeThinkingEntry();
    this.isBusy = false;
    this.freezeTurnStats("failed");
    if (!this.out.isTTY) {
      if (this.hasStreamedTextInSegment) {
        this.out.write("\n");
        this.hasStreamedTextInSegment = false;
      }
      if (this.hasStreamedReasoningInSegment) {
        this.out.write("\n");
        this.hasStreamedReasoningInSegment = false;
      }
      this.out.write(`${this.style.red("✗ 错误:")} ${message}\n\n`);
      return;
    }
    this.hasStreamedTextInSegment = false;
    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      this.welcomeNotice = { kind: "error", text: message.replace(/\r?\n/g, " ").trim() };
      this.renderViewport();
      return;
    }
    this.entries.push({ kind: "error", text: message });
    this.renderViewport();
  }

  clearScreen(): void {
    this.stopSpinner();
    this.welcomeNotice = undefined;
    this.welcomeNotice = undefined;
    this.entries.length = 0;
    this.lastRenderedTranscriptLines = [];
    this.lastTranscriptArea = undefined;
    this.transcriptSelection = undefined;
    this.sessionTitle = "";
    this.transcriptTop = undefined;
    this.lastTokens = 0;
    this.turnStats = undefined;
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.selectedFileIndex = 0;
    if (this.altScreenActive) {
      this.out.write(setTerminalTitle(this.productName));
    }
    if (this.out.isTTY) {
      this.renderViewport();
    }
  }

  dispose(): void {
    this.stopSpinner();
    if (this.statusToastTimer) {
      clearTimeout(this.statusToastTimer);
      this.statusToastTimer = undefined;
    }
    this.exitAltScreen();
  }

  /**
   * 完整视口渲染（仅 TTY 模式）。
   */
  renderViewport(diffOnly = false): void {
    // 启动前和退出后的服务事件可以更新状态，但界面只能写入备用屏幕。
    if (!this.out.isTTY || (this.useAltScreen && !this.altScreenActive)) {
      return;
    }

    const cols = this.getCols();
    const rows = this.getRows();
    const s = this.style;

    if (cols !== this.lastViewportCols || rows !== this.lastViewportRows) {
      this.fullClearPending = true;
      this.lastViewportCols = cols;
      this.lastViewportRows = rows;
    }

    const frameParts: string[] = [ANSI_SYNC_START, ANSI_HIDE_CURSOR];
    const shouldFullClear = this.fullClearPending;
    if (shouldFullClear) {
      frameParts.push(ANSI_CLEAR_SCREEN);
      this.fullClearPending = false;
      this.prevRowContents = [];
    }
    this.lastTranscriptReasoningHitboxes = [];
    this.lastTranscriptToolHitboxes = [];
    this.lastTranscriptToolGroupHitboxes = [];
    this.lastTranscriptStart = 0;
    this.lastTranscriptMaxStart = 0;
    this.lastJumpLatestHitbox = undefined;
    this.lastPromptDockHitbox = undefined;

    if (this.entries.length === 0 && this.bannerInfo && !this.promptDockState) {
      // 欢迎页的标志与输入框居中排列。
      const cardW = Math.max(50, Math.min(76, cols - 8));
      const cardLeft = Math.max(3, Math.floor((cols - cardW) / 2) + 1);
      const logoLines = this.buildBigLogoLines();
      const subtitle = `${this.themeText("/help")} ${s.dim(`for commands · v${this.productVersion}`)}`;

      const {
        cardLines,
        cursorColOffset,
        cursorRowOffset,
        inputRowStartOffset,
        inputRows,
        attachmentChips,
        permOffset,
        permWidth,
        thinkingOffset,
        thinkingWidth
      } = this.buildInputCardLines(
        cardW,
        this.bannerInfo,
        'Ask anything... (Ctrl+V 粘贴图片 / 拖入图片)',
        rows - logoLines.length - 13
      );
      const totalH = logoLines.length + 6 + cardLines.length;
      const startRow = Math.max(2, Math.floor((rows - 2 - totalH) / 2));

      for (let i = 0; i < logoLines.length; i++) {
        const line = logoLines[i]!;
        const pad = Math.max(1, Math.floor((cols - displayWidth(line)) / 2) + 1);
        frameParts.push(moveTo(startRow + i, pad) + line);
      }

      const subPad = Math.max(1, Math.floor((cols - displayWidth(subtitle)) / 2) + 1);
      frameParts.push(moveTo(startRow + logoLines.length + 1, subPad) + subtitle);

      const cardTop = startRow + logoLines.length + 4;
      const hintRow = cardTop + cardLines.length + 1;
      const cwdText = s.dim(truncatePlain(this.bannerInfo.cwd, Math.max(14, cardW - 30)));
      const keysText = `${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("/")} ${s.dim("commands")}  ${s.brightWhite("esc")} ${s.dim("exit")}`;
      const hintGap = Math.max(1, cardW - displayWidth(cwdText) - displayWidth(keysText));
      frameParts.push(moveTo(hintRow, cardLeft) + cwdText + " ".repeat(hintGap) + keysText);

      const footerRow = Math.max(hintRow + 2, rows - 1);
      if (this.welcomeNotice && hintRow + 2 < footerRow) {
        const prefix =
          this.welcomeNotice.kind === "error"
            ? s.red("✗ ")
            : this.welcomeNotice.kind === "warn"
              ? s.yellow("⚠ ")
              : s.cyan("ℹ ");
        const noticeText = truncatePlain(this.welcomeNotice.text, Math.max(16, cardW - 2));
        const styledNotice =
          this.welcomeNotice.kind === "error"
            ? s.red(noticeText)
            : this.welcomeNotice.kind === "warn"
              ? s.yellow(noticeText)
              : s.dim(noticeText);
        frameParts.push(moveTo(hintRow + 2, cardLeft) + prefix + styledNotice);
      }

      // 底部状态栏保留一行底边距及左右边距。
      const footerLeft = `${s.green("●")} ${s.dim(`${this.bannerInfo.toolNames.length} tools loaded`)} ${s.gray("/tools")}`;
      const footerRight = s.dim(this.productVersion);
      const footerGap = Math.max(1, cols - displayWidth(footerLeft) - displayWidth(footerRight) - 6);
      frameParts.push(moveTo(footerRow, 4) + footerLeft + " ".repeat(footerGap) + footerRight);

      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3,
        inputRowStartOffset,
        inputRows,
        attachmentChips: attachmentChips.map((chip) => ({
          index: chip.index,
          row: cardTop + chip.rowOffset,
          left: cardLeft + chip.leftOffset,
          right: cardLeft + chip.rightOffset,
          removeLeft: cardLeft + chip.removeLeftOffset,
          removeRight: cardLeft + chip.removeRightOffset
        })),
        permLeft: permOffset !== undefined ? cardLeft + permOffset : undefined,
        permRight: permOffset !== undefined ? cardLeft + permOffset + permWidth - 1 : undefined,
        permRow: permOffset !== undefined ? cardTop + cardLines.length - 2 : undefined,
        thinkingLeft: thinkingOffset !== undefined ? cardLeft + thinkingOffset : undefined,
        thinkingRight:
          thinkingOffset !== undefined ? cardLeft + thinkingOffset + thinkingWidth - 1 : undefined,
        thinkingRow: thinkingOffset !== undefined ? cardTop + cardLines.length - 2 : undefined
      };

      const renderCardTo = (parts: string[]): void => {
        for (let i = 0; i < cardLines.length; i++) {
          parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
        }
      };

      let output = "";
      if (this.modalState) {
        this.prevRowContents = [];
        renderCardTo(frameParts);
        output = this.composeDiffFrame(rows, frameParts, true);
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const modalParts: string[] = [];
        this.appendCenteredModal(modalParts, cols, rows);
        output += modalParts.join("");
      } else if (this.popupItems.length > 0 && !this.isBusy) {
        // 背景暗化，但输入卡片与命令弹窗同时保持全亮高亮
        this.prevRowContents = [];
        output = this.composeDiffFrame(rows, frameParts, true);
        if (s.enabled) {
          output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
        }
        const activeParts: string[] = [];
        renderCardTo(activeParts);
        this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        activeParts.push(moveTo(cardTop + cursorRowOffset, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
        output += activeParts.join("");
      } else {
        renderCardTo(frameParts);
        this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        output = this.composeDiffFrame(rows, frameParts, true);
        if (!this.isBusy && !this.permPopupOpen) {
          output += moveTo(cardTop + cursorRowOffset, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
        }
      }

      this.out.write(output + ANSI_SYNC_END);
      return;
    }

    // 对话模式：顶部留白 1 行（会话标题已移至侧边栏头部），宽屏 (>=96 cols) 常驻右侧边栏
    const showSidebar = this.isSidebarVisible();
    const sidebarW = showSidebar ? this.getSidebarWidth() : 0;
    const mainCols = showSidebar ? cols - sidebarW - 1 : cols;
    const cardW = Math.max(40, mainCols - 4);
    const cardLeft = 3;

    const activeDock = this.promptDockState;
    const dockBuilt = activeDock ? this.buildPromptDockLines(cardW, activeDock, rows) : undefined;
    const builtCard = this.buildInputCardLines(cardW, this.bannerInfo, "Ask anything... (/help 查看命令)", rows - 12);
    const cursorRowOffset = builtCard.cursorRowOffset;
    const dockHeight = dockBuilt ? dockBuilt.lines.length : builtCard.cardLines.length;

    const headerRows = 1;
    const footerRows = dockHeight + 3; // topGap(1) + dock/card(dockHeight) + bottomGap(1) + status(1)
    const bodyHeight = Math.max(4, rows - headerRows - footerRows);

    const { lines: rawRenderedLines, toolRanges, toolGroupRanges, reasoningHeaders } =
      this.buildTranscriptLinesWithMeta(mainCols - 4);
    // 底部预留 3 行弹性留白，防止长内容最后几行紧贴输入框难以阅读
    const renderedLines =
      rawRenderedLines.length > 0 ? [...rawRenderedLines, "", "", ""] : rawRenderedLines;
    this.lastRenderedTranscriptLines = renderedLines;
    const maxScroll = Math.max(0, renderedLines.length - bodyHeight);
    const startIdx = Math.min(this.transcriptTop ?? maxScroll, maxScroll);
    this.lastTranscriptStart = startIdx;
    this.lastTranscriptMaxStart = maxScroll;
    if (this.transcriptTop !== undefined) this.transcriptTop = startIdx;
    const endIdx = Math.min(renderedLines.length, startIdx + bodyHeight);
    const scrollOffset = maxScroll - startIdx;
    const visible = renderedLines.slice(startIdx, endIdx);
    this.lastTranscriptArea = {
      startRow: headerRows + 1,
      endRow: headerRows + Math.max(1, visible.length),
      startCol: 3,
      maxCols: Math.max(1, mainCols - 4),
      startIdx
    };

    for (let i = 0; i < visible.length; i++) {
      const absLine = startIdx + i;
      let renderedLine = visible[i]!;
      const tSel = this.transcriptSelection;
      if (tSel && absLine >= tSel.startLine && absLine <= tSel.endLine) {
        const lineW = Math.max(1, displayWidth(renderedLine));
        const cStart = absLine === tSel.startLine ? tSel.startCol : 0;
        const cEnd = absLine === tSel.endLine ? tSel.endCol : lineW;
        renderedLine = highlightStyledLineByDisplayCols(renderedLine, cStart, cEnd, s.enabled);
      }
      frameParts.push(moveTo(headerRows + 1 + i, 3) + renderedLine);
    }
    for (const header of reasoningHeaders) {
      if (header.line >= startIdx && header.line < endIdx) {
        this.lastTranscriptReasoningHitboxes.push({
          entryIndex: header.entryIndex,
          row: headerRows + 1 + header.line - startIdx,
          left: 3,
          right: Math.max(3, mainCols - 2)
        });
      }
    }
    for (const grp of toolGroupRanges) {
      if (grp.line >= startIdx && grp.line < endIdx) {
        this.lastTranscriptToolGroupHitboxes.push({
          groupId: grp.groupId,
          row: headerRows + 1 + (grp.line - startIdx),
          left: 3,
          right: Math.max(3, mainCols - 2)
        });
      }
    }
    for (const range of toolRanges) {
      const visStart = Math.max(range.startLine, startIdx);
      const visEnd = Math.min(range.endLine, endIdx - 1);
      if (visStart <= visEnd) {
        this.lastTranscriptToolHitboxes.push({
          callId: range.callId,
          startRow: headerRows + 1 + (visStart - startIdx),
          endRow: headerRows + 1 + (visEnd - startIdx),
          left: 3,
          right: Math.max(3, mainCols - 2)
        });
      }
    }

    // 底部固定输入卡片（或交互式 PromptDock，与最底行状态栏之间间隔 1 行）
    const cardTop = rows - 1 - dockHeight;
    let cardLines: string[];
    let cursorColOffset = 3;
    if (dockBuilt && activeDock) {
      cardLines = dockBuilt.lines;
      this.lastInputHitbox = undefined;
      this.lastPromptDockHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        optionRows: dockBuilt.optionRelRows.map((o) => ({
          row: cardTop + o.relRow,
          index: o.index
        }))
      };
    } else {
      cardLines = builtCard.cardLines;
      cursorColOffset = builtCard.cursorColOffset;
      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3,
        inputRowStartOffset: builtCard.inputRowStartOffset,
        inputRows: builtCard.inputRows,
        attachmentChips: builtCard.attachmentChips.map((chip) => ({
          index: chip.index,
          row: cardTop + chip.rowOffset,
          left: cardLeft + chip.leftOffset,
          right: cardLeft + chip.rightOffset,
          removeLeft: cardLeft + chip.removeLeftOffset,
          removeRight: cardLeft + chip.removeRightOffset
        })),
        permLeft: builtCard.permOffset !== undefined ? cardLeft + builtCard.permOffset : undefined,
        permRight:
          builtCard.permOffset !== undefined
            ? cardLeft + builtCard.permOffset + builtCard.permWidth - 1
            : undefined,
        permRow: builtCard.permOffset !== undefined ? cardTop + cardLines.length - 2 : undefined,
        thinkingLeft:
          builtCard.thinkingOffset !== undefined ? cardLeft + builtCard.thinkingOffset : undefined,
        thinkingRight:
          builtCard.thinkingOffset !== undefined
            ? cardLeft + builtCard.thinkingOffset + builtCard.thinkingWidth - 1
            : undefined,
        thinkingRow: builtCard.thinkingOffset !== undefined ? cardTop + cardLines.length - 2 : undefined
      };
    }

    if (showSidebar) {
      const sidebarLeft = cols - sidebarW + 1;
      this.appendRightSidebar(frameParts, sidebarLeft, sidebarW, rows - 1);
    } else {
      this.lastSidebarHitbox = undefined;
    }

    // 最底行状态栏（上方留 1 行黑色间距，保持单行克制不重复）
    const cwd = this.bannerInfo?.cwd ?? process.cwd();
    const pulseBar = this.isBusy ? `${this.buildBusyPulseBar()} ` : "";
    const statusLeft = this.statusToast
      ? `${pulseBar}${s.green(this.statusToast)}`
      : pulseBar + s.dim(truncatePlain(cwd, Math.max(14, cols - 48)));
    const scrollHint =
      scrollOffset > 0 ? `${s.yellow(`↑${scrollOffset}`)} · ` : "";
    const tokenText =
      !showSidebar && this.lastTokens > 0 ? `${this.lastTokens} tokens · ` : "";
    const statusRight = this.isBusy
      ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("esc")} ${s.dim("cancel")}`
      : cols >= 96
        ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+b")} ${s.dim(showSidebar ? "hide" : "panel")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("esc")} ${s.dim("exit")}`
        : `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("esc")} ${s.dim("exit")}`;
    const statusGap = Math.max(1, cols - displayWidth(statusLeft) - displayWidth(statusRight) - 4);
    frameParts.push(moveTo(rows, 3) + statusLeft + " ".repeat(statusGap) + statusRight);

    const renderCardTo = (parts: string[]): void => {
      for (let i = 0; i < cardLines.length; i++) {
        parts.push(moveTo(cardTop + i, cardLeft) + cardLines[i]!);
      }
    };

    let output = "";
    if (this.modalState) {
      this.prevRowContents = [];
      if (!shouldFullClear) {
        frameParts.unshift(ANSI_CLEAR_SCREEN);
      }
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
      this.prevRowContents = [];
      if (!shouldFullClear) {
        frameParts.unshift(ANSI_CLEAR_SCREEN);
      }
      output = frameParts.join("");
      if (s.enabled) {
        output = `\x1b[2m${output.replaceAll("\x1b[0m", "\x1b[0m\x1b[2m")}\x1b[0m`;
      }
      const activeParts: string[] = [];
      renderCardTo(activeParts);
      this.appendSlashPopup(activeParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      activeParts.push(moveTo(cardTop + cursorRowOffset, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR);
      output += activeParts.join("");
    } else {
      if (scrollOffset > 0 && cardTop - 1 > headerRows) {
        const label = "Jump to latest ↓";
        const pill = s.enabled ? `\x1b[48;5;236;38;5;252m ${label} \x1b[0m` : `[${label}]`;
        const pillW = displayWidth(pill);
        const pillLeft = Math.max(3, cardLeft + cardW - pillW);
        const pillRow = cardTop - 1;
        frameParts.push(moveTo(pillRow, pillLeft) + pill);
        this.lastJumpLatestHitbox = {
          row: pillRow,
          left: pillLeft,
          right: pillLeft + pillW - 1
        };
      }
      renderCardTo(frameParts);
      this.appendSlashPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      const cursorSuffix =
        dockBuilt && activeDock
          ? dockBuilt.cursorRelRow !== undefined && dockBuilt.cursorColOffset !== undefined
            ? moveTo(cardTop + dockBuilt.cursorRelRow, cardLeft + dockBuilt.cursorColOffset) +
              ANSI_SHOW_CURSOR
            : ""
          : !this.isBusy && !this.permPopupOpen
            ? moveTo(cardTop + cursorRowOffset, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR
            : "";
      output = this.composeDiffFrame(rows, frameParts, shouldFullClear || !diffOnly) + cursorSuffix;
    }

    this.out.write(output + ANSI_SYNC_END);
  }

  private buildPromptDockLines(
    cardW: number,
    state: PromptDockState,
    totalRows: number
  ): {
    lines: string[];
    optionRelRows: Array<{ relRow: number; index: number }>;
    cursorRelRow?: number | undefined;
    cursorColOffset?: number | undefined;
  } {
    const s = this.style;
    const innerW = Math.max(20, cardW - 3);
    const barColor = state.kind === "approval" ? "38;5;214" : this.themeBarCode();
    const lines: string[] = [s.cardHalfTop(innerW, barColor)];
    const optionRelRows: Array<{ relRow: number; index: number }> = [];
    let cursorRelRow: number | undefined;
    let cursorColOffset: number | undefined;

    const pushRow = (content: string): number => {
      const relRow = lines.length;
      lines.push(s.cardRow(barColor, ` ${truncateByDisplayWidth(content, innerW - 1)}`, innerW));
      return relRow;
    };

    pushRow(state.kind === "approval" ? s.yellow(state.header) : s.muted(state.header));
    pushRow("");
    pushRow(s.bold(s.brightWhite(state.prompt)));

    if (state.detailLines && state.detailLines.length > 0) {
      const maxDetails = Math.max(2, Math.min(6, Math.floor(totalRows / 4)));
      for (const dl of state.detailLines.slice(0, maxDetails)) {
        if (dl.startsWith("+") && !dl.startsWith("+++")) {
          pushRow(s.green(dl));
        } else if (dl.startsWith("-") && !dl.startsWith("---")) {
          pushRow(s.red(dl));
        } else {
          pushRow(s.dim(dl));
        }
      }
    }

    pushRow("");
    const maxOptionSlots = Math.max(2, Math.floor(Math.max(4, totalRows - 10) / 2));
    let startOptIdx = 0;
    let endOptIdx = state.options.length;
    if (state.options.length > maxOptionSlots) {
      startOptIdx = Math.max(
        0,
        Math.min(
          state.options.length - maxOptionSlots,
          state.selectedIndex - Math.floor(maxOptionSlots / 2)
        )
      );
      endOptIdx = Math.min(state.options.length, startOptIdx + maxOptionSlots);
    }

    if (startOptIdx > 0) {
      pushRow(s.dim(`  ↑ 还有 ${startOptIdx} 项`));
    }

    for (let idx = startOptIdx; idx < endOptIdx; idx++) {
      const opt = state.options[idx]!;
      const selected = idx === state.selectedIndex;
      const numPrefix = `${idx + 1}. `;
      const checkPrefix = state.multiple && !opt.isCustom ? (opt.checked ? "[✓] " : "[ ] ") : "";
      const labelStyled = selected
        ? s.bold(this.themeText(`${numPrefix}${checkPrefix}${opt.label}`))
        : `${s.dim(numPrefix)}${checkPrefix}${s.brightWhite(opt.label)}`;
      const optRow = pushRow(labelStyled);
      optionRelRows.push({ relRow: optRow, index: idx });

      if (opt.isCustom && selected && state.isEditingCustom) {
        const typed = state.customText ?? "";
        const cursor = Math.max(0, Math.min(typed.length, state.customCursor ?? typed.length));
        const availW = Math.max(10, innerW - 7);
        const beforeCursor = typed.slice(0, cursor);
        const visibleBefore = sliceTailByWidth(beforeCursor, availW);
        const visibleAfter = truncatePlain(
          typed.slice(cursor),
          Math.max(0, availW - displayWidth(visibleBefore))
        );
        const customLine = `   ${s.cyan(">")} ${s.brightWhite(visibleBefore + visibleAfter)}`;
        cursorRelRow = pushRow(customLine);
        cursorColOffset = 3 + displayWidth(`   > ${visibleBefore}`);
      } else if (opt.description) {
        pushRow(`   ${s.muted(opt.description)}`);
      }
    }

    if (endOptIdx < state.options.length) {
      pushRow(s.dim(`  ↓ 还有 ${state.options.length - endOptIdx} 项`));
    }

    pushRow("");
    pushRow(this.formatDockFooterHint(state.footerHint));
    lines.push(s.cardHalfBottom(innerW, barColor));
    return { lines, optionRelRows, cursorRelRow, cursorColOffset };
  }

  private formatDockFooterHint(hint: string): string {
    const s = this.style;
    return hint
      .split("  ")
      .map((part) => {
        const spaceIdx = part.indexOf(" ");
        if (spaceIdx === -1) {
          return s.dim(part);
        }
        const keyPart = part.slice(0, spaceIdx);
        const descPart = part.slice(spaceIdx + 1);
        return `${s.brightWhite(keyPart)} ${s.dim(descPart)}`;
      })
      .join("  ");
  }

  /** 往返律动方块：头部大方块，尾迹体积递减，空槽灰点 */
  private buildBusyPulseBar(): string {
    return computePulseLevels(this.spinnerFrame)
      .map((level) => {
        const glyph = PULSE_GLYPHS[level] ?? PULSE_GLYPHS[0];
        if (level === 0) {
          return this.style.gray(glyph);
        }
        return level === 3 ? this.style.bold(this.themeText(glyph)) : this.themeText(glyph);
      })
      .join("");
  }

  private composeDiffFrame(
    rows: number,
    frameParts: readonly string[],
    forceFull: boolean
  ): string {
    const rowBuckets = Array.from({ length: rows }, () => "");
    const prefixParts: string[] = [];
    for (const part of frameParts) {
      const m = part.match(/^\x1b\[(\d+);(\d+)H/);
      if (m) {
        const r = Number(m[1]);
        if (r >= 1 && r <= rows) {
          rowBuckets[r - 1] += part;
          continue;
        }
      }
      prefixParts.push(part);
    }

    if (forceFull || this.prevRowContents.length !== rows) {
      this.prevRowContents = rowBuckets;
      if (forceFull) {
        const fullLines: string[] = [...prefixParts];
        for (let r = 0; r < rows; r++) {
          fullLines.push(moveTo(r + 1, 1) + "\x1b[2K" + rowBuckets[r]!);
        }
        return fullLines.join("");
      }
      return prefixParts.join("") + rowBuckets.join("");
    }

    const diffParts: string[] = [...prefixParts];
    for (let r = 0; r < rows; r++) {
      const next = rowBuckets[r]!;
      if (next !== this.prevRowContents[r]) {
        diffParts.push(moveTo(r + 1, 1) + "\x1b[2K" + next);
      }
    }
    this.prevRowContents = rowBuckets;
    return diffParts.join("");
  }

  private appendRightSidebar(
    frameParts: string[],
    sidebarLeft: number,
    sidebarW: number,
    panelHeight: number
  ): void {
    this.lastSidebarHitbox = renderRightSidebar(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      sessionTitle: this.sessionTitle,
      lastTokens: this.lastTokens,
      toolCount: this.bannerInfo?.toolNames.length ?? 0,
      taskPlan: this.taskPlan,
      turnStats: this.turnStats,
      nowMs: Date.now(),
      subagents: this.subagentSummary,
      orderedFiles: this.getOrderedFileChanges(),
      selectedFileIndex: this.selectedFileIndex,
      sidebarLeft,
      sidebarW,
      panelHeight
    });
  }

  private appendCenteredModal(frameParts: string[], cols: number, rows: number): void {
    const res = renderCenteredModal(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      modal: this.modalState,
      cols,
      rows
    });
    this.lastModalHitbox = res.hitbox;
    this.modalMaxScroll = res.maxScroll;
    this.modalBodyRows = res.bodyRows;
  }

  private appendPermissionPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    this.lastPermPopupHitbox = renderPermissionPopup(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      permPopupOpen: this.permPopupOpen,
      hasModal: Boolean(this.modalState),
      activePerm: this.bannerInfo?.permissionMode ?? this.permissionMode,
      selectedIdx: this.permPopupSelectedIdx,
      cardTop,
      cardLeft,
      cardW,
      rows,
      cardHeight
    });
  }

  private appendSlashPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    this.lastPopupHitbox = renderSlashPopup(frameParts, {
      style: this.style,
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      isBusy: this.isBusy,
      popupItems: this.popupItems,
      popupSelectedIdx: this.popupSelectedIdx,
      popupScrollOffset: this.popupScrollOffset,
      cardTop,
      cardLeft,
      cardW,
      rows,
      cardHeight
    });
  }

  private buildBigLogoLines(): readonly string[] {
    const pluginLines = this.renderLogo?.(this.style.enabled);
    if (pluginLines?.length) {
      return pluginLines;
    }
    return this.customLogoLines?.map((line) => this.style.accent(line)) ?? buildBigLogoLines(this.style);
  }

  private buildInputCardLines(
    cardWidth: number,
    info: BannerInfo | undefined,
    placeholderText: string,
    availableRows: number
  ) {
    return buildInputCardLines({
      maxInputRows: Math.min(6, availableRows),
      multiline: this.multiline,
      style: this.style,
      cardWidth,
      info,
      placeholderText,
      isBusy: this.isBusy,
      inputText: this.inputText,
      inputCursor: this.inputCursor,
      inputSelection: this.inputSelection,
      attachments: this.stagedAttachments,
      isBuildMode: this.isBuildMode(),
      themeBarCode: this.themeBarCode(),
      themeText: (text) => this.themeText(text),
      sidebarVisible: this.isSidebarVisible(),
      permissionMode: this.permissionMode,
      permPopupOpen: this.permPopupOpen
    });
  }

  private buildTranscriptLinesWithMeta(maxWidth: number): {
    lines: string[];
    toolRanges: Array<{ callId: string; startLine: number; endLine: number }>;
    toolGroupRanges: Array<{ groupId: string; line: number }>;
    reasoningHeaders: Array<{ entryIndex: number; line: number }>;
  } {
    return buildTranscriptLinesWithMeta({
      style: this.style,
      entries: this.entries,
      maxWidth,
      themeBarCode: this.themeBarCode(),
      spinnerFrame: this.spinnerFrame,
      thinkingStartMs: this.thinkingStartMs,
      collapsedToolGroups: this.collapsedToolGroups,
      expandedToolGroups: this.expandedToolGroups
    });
  }

  private writeBoxBanner(info: BannerInfo): void {
    this.out.write(buildBoxBannerText(this.style, this.getCols(), info, {
      productName: this.productName,
      productVersion: this.productVersion
    }));
  }
}
