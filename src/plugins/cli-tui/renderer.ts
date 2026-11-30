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
  DialogRenderState,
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
  permissionMode?: PermissionPolicyMode | undefined;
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

export interface PermissionMenuOption {
  mode: PermissionPolicyMode;
  icon: string;
  label: string;
  badge?: string | undefined;
  description: string;
}

export const PERMISSION_MENU_OPTIONS: readonly PermissionMenuOption[] = [
  {
    mode: "ask",
    icon: "⚑",
    label: "每次询问",
    badge: "默认",
    description: "写入与命令均弹窗确认"
  },
  {
    mode: "auto-safe",
    icon: "◈",
    label: "自动审批",
    description: "安全写入与只读命令自动放行"
  },
  {
    mode: "allow-all",
    icon: "▲",
    label: "全部允许",
    description: "除高危命令外自动放行"
  },
  {
    mode: "deny-all",
    icon: "⊘",
    label: "严格拦截",
    description: "仅放行只读工具，拦截修改"
  }
];

export interface TurnSummary {
  status: "completed" | "budget_exhausted" | "cancelled";
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
  mode?: RuntimeMode | undefined;
}

export type ModalRenderState = DialogRenderState;

export type HitTestResult =
  | { target: "modal_back" }
  | { target: "modal_close" }
  | { target: "modal_action"; key: string }
  | { target: "modal_item"; index: number; item: DialogOption }
  | { target: "modal_box" }
  | { target: "popup_item"; index: number; item: SlashCommandItem }
  | { target: "popup_box" }
  | { target: "perm_item"; index: number; mode: PermissionPolicyMode }
  | { target: "perm_box" }
  | { target: "sidebar_file"; index: number; path: string }
  | { target: "sidebar_diff" }
  | { target: "sidebar_box" }
  | { target: "input_permission" }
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

interface PermPopupHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  itemStartRow: number;
  rowsPerItem: number;
  options: readonly PermissionMenuOption[];
}

interface InputHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  textStartCol: number;
  permLeft?: number | undefined;
  permRight?: number | undefined;
  permRow?: number | undefined;
}

interface SidebarHitbox {
  left: number;
  top: number;
  width: number;
  height: number;
  fileRows: Array<{ row: number; index: number; path: string }>;
  diffStartRow?: number | undefined;
  diffEndRow?: number | undefined;
}

type TranscriptEntry =
  | { kind: "user"; text: string }
  | { kind: "thinking"; step: number }
  | { kind: "assistant"; text: string }
  | {
      kind: "tool";
      callId: string;
      name: string;
      argsPreview: string;
      status: "running" | "ok" | "error";
      resultPreview?: string | undefined;
      fullOutput?: string | undefined;
      collapsed?: boolean | undefined;
      elapsedMs?: number | undefined;
    }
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
  private lastPermPopupHitbox: PermPopupHitbox | undefined;
  private lastInputHitbox: InputHitbox | undefined;
  private permissionMode: PermissionPolicyMode = "ask";
  private permPopupOpen = false;
  private permPopupSelectedIdx = 0;
  private sidebarCollapsed = false;
  private taskPlan: TaskPlanSnapshot = { steps: [], updatedAt: "" };
  private fileChanges: readonly FileChangeDiffRecord[] = [];
  private selectedFileIndex = 0;
  private lastSidebarHitbox: SidebarHitbox | undefined;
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

  setModelName(modelName: string): void {
    if (this.bannerInfo) {
      this.bannerInfo = { ...this.bannerInfo, modelName };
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

  getLastTokens(): number {
    return this.lastTokens;
  }

  loadSessionMessages(
    messages: readonly ChatMessage[],
    sessionId?: string,
    restoredTokens = 0
  ): void {
    this.stopSpinner();
    this.entries.length = 0;
    this.scrollOffset = 0;
    this.lastTokens = Math.max(0, restoredTokens);
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.selectedFileIndex = 0;
    this.sessionTitle = sessionId ? `Session: ${sessionId}` : "";

    const toolEntriesById = new Map<string, Extract<TranscriptEntry, { kind: "tool" }>>();

    for (const msg of messages) {
      if (msg.role === "user") {
        if (this.sessionTitle === "" || this.sessionTitle.startsWith("Session: ")) {
          this.sessionTitle = summarizeSessionTitle(msg.content);
        }
        this.entries.push({ kind: "user", text: msg.content });
      } else if (msg.role === "assistant") {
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
          if (msg.content.startsWith("错误:") || msg.content.startsWith("[恢复提示]")) {
            entry.status = "error";
          }
        }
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

    const input = this.lastInputHitbox;
    if (
      input &&
      x >= input.left &&
      x < input.left + input.width &&
      y >= input.top &&
      y < input.top + input.height
    ) {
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

  onToolEnd(
    callId: string,
    name: string,
    ok: boolean,
    outputPreview?: string,
    fullOutput?: string
  ): void {
    const startMs = this.toolStarts.get(callId);
    this.toolStarts.delete(callId);
    const elapsedMs = startMs !== undefined ? Date.now() - startMs : undefined;
    const rawFull = fullOutput ?? outputPreview ?? "";
    const compact = (outputPreview ?? rawFull).replace(/\r?\n/g, " ⏎ ").trim();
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
    this.scrollOffset = 0;
    this.renderViewport();
  }

  toggleToolOutputs(): boolean {
    const expandable = this.entries.filter(
      (e): e is Extract<TranscriptEntry, { kind: "tool" }> =>
        e.kind === "tool" &&
        e.status !== "running" &&
        Boolean(e.fullOutput && (e.fullOutput.includes("\n") || e.fullOutput.length > 72))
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
    this.stopSpinner();
    this.entries.length = 0;
    this.sessionTitle = "";
    this.scrollOffset = 0;
    this.lastTokens = 0;
    this.toolStarts.clear();
    this.isBusy = false;
    this.busyLabel = "";
    this.hasStreamedTextInSegment = false;
    this.selectedFileIndex = 0;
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

      const { cardLines, cursorColOffset, permOffset, permWidth } = this.buildInputCardLines(
        cardW,
        this.bannerInfo,
        'Ask anything... "帮我计算 2+3"'
      );
      this.lastInputHitbox = {
        left: cardLeft,
        top: cardTop,
        width: cardW,
        height: cardLines.length,
        textStartCol: cardLeft + 3,
        permLeft: permOffset !== undefined ? cardLeft + permOffset : undefined,
        permRight: permOffset !== undefined ? cardLeft + permOffset + permWidth - 1 : undefined,
        permRow: permOffset !== undefined ? cardTop + 3 : undefined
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
        this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
        output = frameParts.join("");
        if (!this.isBusy && !this.permPopupOpen) {
          output += moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
        }
      }

      this.out.write(output);
      return;
    }

    // 对话模式：顶部留白 1 行（会话标题已移至侧边栏头部），宽屏 (>=96 cols) 常驻右侧边栏
    const showSidebar = this.isSidebarVisible();
    const sidebarW = showSidebar ? this.getSidebarWidth() : 0;
    const mainCols = showSidebar ? cols - sidebarW - 1 : cols;
    const headerRows = 1;
    const footerRows = 7; // card(5) + gap(1) + status(1)
    const bodyHeight = Math.max(4, rows - headerRows - footerRows);

    const renderedLines = this.buildTranscriptLines(mainCols - 4);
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
    const cardW = Math.max(40, mainCols - 4);
    const cardLeft = 3;
    const cardTop = rows - 6;
    const { cardLines, cursorColOffset, permOffset, permWidth } = this.buildInputCardLines(
      cardW,
      this.bannerInfo,
      "Ask anything... (/help 查看命令)"
    );
    this.lastInputHitbox = {
      left: cardLeft,
      top: cardTop,
      width: cardW,
      height: cardLines.length,
      textStartCol: cardLeft + 3,
      permLeft: permOffset !== undefined ? cardLeft + permOffset : undefined,
      permRight: permOffset !== undefined ? cardLeft + permOffset + permWidth - 1 : undefined,
      permRow: permOffset !== undefined ? cardTop + 3 : undefined
    };

    if (showSidebar) {
      const sidebarLeft = cols - sidebarW + 1;
      this.appendRightSidebar(frameParts, sidebarLeft, sidebarW, rows - 1);
    } else {
      this.lastSidebarHitbox = undefined;
    }

    // 最底行状态栏（上方留 1 行黑色间距，保持单行克制不重复）
    const cwd = this.bannerInfo?.cwd ?? process.cwd();
    const statusLeft = s.dim(truncatePlain(cwd, Math.max(14, cols - 40)));
    const scrollHint =
      this.scrollOffset > 0 ? `${s.yellow(`↑${this.scrollOffset}`)} · ` : "";
    const tokenText =
      !showSidebar && this.lastTokens > 0 ? `${this.lastTokens} tokens · ` : "";
    const statusRight = this.isBusy
      ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+c")} ${s.dim("cancel")}`
      : cols >= 96
        ? `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("ctrl+b")} ${s.dim(showSidebar ? "hide" : "panel")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`
        : `${s.dim(`${scrollHint}${tokenText}`)}${s.brightWhite("tab")} ${s.dim("mode")}  ${s.brightWhite("ctrl+k")} ${s.dim("keys")}  ${s.brightWhite("ctrl+c")} ${s.dim("exit")}`;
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
      this.appendPermissionPopup(frameParts, cardTop, cardLeft, cardW, rows, cardLines.length);
      output = frameParts.join("");
      if (!this.isBusy && !this.permPopupOpen) {
        output += moveTo(cardTop + 1, cardLeft + cursorColOffset) + ANSI_SHOW_CURSOR;
      }
    }

    this.out.write(output);
  }

  private appendRightSidebar(
    frameParts: string[],
    sidebarLeft: number,
    sidebarW: number,
    panelHeight: number
  ): void {
    const s = this.style;
    const innerW = Math.max(20, sidebarW - 4);
    const totalRows = Math.max(4, panelHeight);
    const bodySlots = totalRows - 2; // 顶部留白(1) + 底部留白(1)

    interface SidebarRowSpec {
      text: string;
      bg?: string | undefined;
      selectedBar?: boolean | undefined;
      fileIndex?: number | undefined;
      filePath?: string | undefined;
      isDiff?: boolean | undefined;
    }

    const contentRows: SidebarRowSpec[] = [];
    const pushText = (text: string): void => {
      contentRows.push({ text });
    };

    // 1. 会话头部（标题从主区移至侧边栏顶部 + Context 汇总，不重复 Mode）
    const sessionName = truncateByDisplayWidth(this.sessionTitle || "New Session", innerW);
    pushText(s.bold(s.brightWhite(sessionName)));
    const toolCount = this.bannerInfo?.toolNames.length ?? 0;
    pushText(
      `${s.light(`${this.lastTokens} tokens`)} ${s.muted("·")} ${s.muted(`${toolCount} tools`)}`
    );
    pushText("");

    // 2. 任务拆解与进度预览（P12-2）
    const steps = this.taskPlan.steps;
    const doneSteps = steps.filter((st) => st.status === "done").length;
    const failedSteps = steps.filter((st) => st.status === "failed").length;
    const taskTitle = s.bold(this.themeText("▼ 任务规划"));
    const pct = steps.length > 0 ? Math.round((doneSteps / steps.length) * 100) : 0;
    const taskCount =
      steps.length > 0 ? s.light(`${doneSteps}/${steps.length} · ${pct}%`) : s.muted("0");
    const taskGap = Math.max(1, innerW - displayWidth(taskTitle) - displayWidth(taskCount));
    pushText(`${taskTitle}${" ".repeat(taskGap)}${taskCount}`);

    if (steps.length === 0) {
      pushText(s.muted("  暂无任务拆解"));
    } else {
      const barW = Math.max(10, Math.min(22, innerW - 8));
      const filled = Math.round((doneSteps / steps.length) * barW);
      const bar = `${this.themeText("━".repeat(filled))}${s.muted("─".repeat(barW - filled))}`;
      const statusSuffix = failedSteps > 0 ? ` ${s.red(`${failedSteps} failed`)}` : "";
      pushText(`  ${bar}${statusSuffix}`);

      if (this.taskPlan.goal) {
        pushText(
          `  ${s.brightWhite(truncateByDisplayWidth(this.taskPlan.goal, Math.max(10, innerW - 2)))}`
        );
      }

      const reservedForFiles =
        this.fileChanges.length > 0
          ? Math.min(10, 4 + Math.min(4, this.fileChanges.length))
          : 3;
      const maxStepLines = Math.max(3, bodySlots - contentRows.length - reservedForFiles);

      let focusIdx = steps.findIndex((st) => st.status === "in_progress");
      if (focusIdx === -1) {
        focusIdx = steps.findIndex((st) => st.status === "failed" || st.status === "pending");
      }
      if (focusIdx === -1) {
        focusIdx = Math.max(0, steps.length - 1);
      }

      const maxVisibleSteps = Math.max(2, Math.min(steps.length, maxStepLines - 2));
      let winStart = Math.max(0, focusIdx - Math.floor(maxVisibleSteps / 2));
      if (winStart + maxVisibleSteps > steps.length) {
        winStart = Math.max(0, steps.length - maxVisibleSteps);
      }
      const winEnd = Math.min(steps.length, winStart + maxVisibleSteps);

      if (winStart > 0) {
        pushText(s.muted(`  ↑ 还有 ${winStart} 项已完成/前置`));
      }

      for (let i = winStart; i < winEnd; i++) {
        const st = steps[i]!;
        const icon =
          st.status === "done"
            ? s.green("✓")
            : st.status === "in_progress"
              ? this.themeText("▸")
              : st.status === "failed"
                ? s.red("✗")
                : st.status === "skipped"
                  ? s.muted("–")
                  : s.light("○");
        const titleMax = Math.max(10, innerW - 4);
        const title = truncateByDisplayWidth(st.title, titleMax);
        const styledTitle =
          st.status === "in_progress"
            ? s.bold(s.brightWhite(title))
            : st.status === "failed"
              ? s.red(title)
              : st.status === "done" || st.status === "skipped"
                ? s.muted(title)
                : s.light(title);
        pushText(`  ${icon} ${styledTitle}`);

        if ((st.status === "in_progress" || st.status === "failed") && st.preview) {
          const previewLines = wrapDisplayLines(st.preview, Math.max(12, innerW - 4)).slice(0, 2);
          for (const pLine of previewLines) {
            pushText(`    ${s.light(pLine)}`);
          }
        }
      }

      if (winEnd < steps.length) {
        pushText(s.muted(`  ↓ 还有 ${steps.length - winEnd} 项待执行`));
      }
    }
    pushText("");

    // 3. 文件变更与行级 Diff 预览（P12-3）
    const orderedFiles = this.getOrderedFileChanges();
    const filesTitle = s.bold(this.themeText("▼ 文件变更"));
    const filesCount =
      orderedFiles.length > 0 ? s.light(`${orderedFiles.length}`) : s.muted("0");
    const filesGap = Math.max(1, innerW - displayWidth(filesTitle) - displayWidth(filesCount));
    pushText(`${filesTitle}${" ".repeat(filesGap)}${filesCount}`);

    if (orderedFiles.length === 0) {
      pushText(s.muted("  暂无文件修改"));
    } else {
      const selectedIdx = Math.max(0, Math.min(orderedFiles.length - 1, this.selectedFileIndex));
      const maxFilesShown = Math.min(orderedFiles.length, 4);
      let fileWinStart = Math.max(0, selectedIdx - Math.floor(maxFilesShown / 2));
      if (fileWinStart + maxFilesShown > orderedFiles.length) {
        fileWinStart = Math.max(0, orderedFiles.length - maxFilesShown);
      }
      const fileWinEnd = Math.min(orderedFiles.length, fileWinStart + maxFilesShown);

      for (let i = fileWinStart; i < fileWinEnd; i++) {
        const ch = orderedFiles[i]!;
        const isSel = i === selectedIdx;
        const statText = `${s.green(`+${ch.addedLines}`)} ${s.red(`-${ch.removedLines}`)}`;
        const nameMax = Math.max(8, innerW - displayWidth(statText) - 4);
        const shortName = truncateByDisplayWidth(ch.path, nameMax);
        const pointer = isSel ? this.themeText("▸") : " ";
        const label = isSel ? s.bold(s.brightWhite(shortName)) : s.light(shortName);
        const gap = Math.max(1, innerW - 3 - displayWidth(shortName) - displayWidth(statText));
        contentRows.push({
          text: ` ${pointer} ${label}${" ".repeat(gap)}${statText}`,
          bg: isSel ? BG_MODAL_SELECTED : BG_MODAL_SURFACE,
          selectedBar: isSel,
          fileIndex: i,
          filePath: ch.path
        });
      }

      const selectedFile = orderedFiles[selectedIdx];
      const remaining = bodySlots - contentRows.length;
      if (selectedFile && remaining >= 3) {
        pushText("");
        const diffTitle = truncateByDisplayWidth(`Diff · ${selectedFile.path}`, innerW);
        contentRows.push({
          text: s.bold(this.themeText(diffTitle)),
          isDiff: true
        });
        const maxDiffLines = Math.max(1, bodySlots - contentRows.length - (remaining >= 5 ? 1 : 0));
        for (const dLine of selectedFile.diffLines.slice(0, maxDiffLines)) {
          const clipped = truncateByDisplayWidth(dLine, Math.max(12, innerW - 2));
          const styled = dLine.startsWith("+ ")
            ? s.green(clipped)
            : dLine.startsWith("- ")
              ? s.red(clipped)
              : dLine.startsWith("@@ ")
                ? s.cyan(clipped)
                : s.light(clipped);
          contentRows.push({
            text: ` ${styled}`,
            isDiff: true
          });
        }
        if (selectedFile.diffLines.length > maxDiffLines && contentRows.length < bodySlots) {
          contentRows.push({
            text: s.muted(` … 点击或 /diff 查看完整 (${selectedFile.diffLines.length} 行)`),
            isDiff: true
          });
        }
      }
    }

    const fileRows: Array<{ row: number; index: number; path: string }> = [];
    let diffStartRow: number | undefined;
    let diffEndRow: number | undefined;

    frameParts.push(moveTo(1, sidebarLeft) + this.paintSurfaceRow("", innerW, BG_MODAL_SURFACE));
    for (let i = 0; i < bodySlots; i++) {
      const rowNum = 2 + i;
      const spec = contentRows[i];
      if (spec?.fileIndex !== undefined && spec.filePath !== undefined) {
        fileRows.push({ row: rowNum, index: spec.fileIndex, path: spec.filePath });
      }
      if (spec?.isDiff) {
        if (diffStartRow === undefined) {
          diffStartRow = rowNum;
        }
        diffEndRow = rowNum;
      }
      frameParts.push(
        moveTo(rowNum, sidebarLeft) +
          this.paintSurfaceRow(
            spec?.text ?? "",
            innerW,
            spec?.bg ?? BG_MODAL_SURFACE,
            spec?.selectedBar ?? false
          )
      );
    }
    frameParts.push(
      moveTo(totalRows, sidebarLeft) + this.paintSurfaceRow("", innerW, BG_MODAL_SURFACE)
    );

    this.lastSidebarHitbox = {
      left: sidebarLeft,
      top: 1,
      width: sidebarW,
      height: totalRows,
      fileRows,
      diffStartRow,
      diffEndRow
    };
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
      ? `\x1b[${this.themeBarCode()}m${bgCode}▌\x1b[0m${bgCode} `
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
    const hasItems = rawItems.length > 0;
    const maxBodyRows = Math.max(4, rows - 12);
    this.modalBodyRows = maxBodyRows;

    let linesRows = 0;
    let itemsRows = 0;
    if (hasLines && hasItems) {
      itemsRows = Math.min(rawItems.length, Math.max(2, Math.floor(maxBodyRows / 2)));
      linesRows = Math.min(displayLines.length, Math.max(2, maxBodyRows - itemsRows - 1));
    } else if (hasLines) {
      linesRows = Math.min(displayLines.length, maxBodyRows);
    } else if (hasItems) {
      itemsRows = Math.min(rawItems.length, maxBodyRows);
    }
    const bodyCount =
      hasLines && hasItems
        ? linesRows + 1 + itemsRows
        : hasLines
          ? linesRows
          : Math.max(1, itemsRows);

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
      frameParts.push(moveTo(curRow, left) + paintRow(s.light(modal.subtitle)));
      curRow += 1;
    }

    // 6. 主体列表或文本行（支持同时展示文本预览 + 可选操作项）
    let itemStartRow = curRow;
    let startIdx = 0;
    let lineStartIdx = 0;
    let visibleItems: readonly DialogOption[] = [];

    const styleModalLine = (line: string): string => {
      if (line.startsWith("+ ")) {
        return s.green(line);
      }
      if (line.startsWith("- ")) {
        return s.red(line);
      }
      if (line.startsWith("@@ ") && line.endsWith("@@")) {
        return s.cyan(line);
      }
      return s.light(line);
    };

    if (hasLines) {
      this.modalMaxScroll = Math.max(0, displayLines.length - linesRows);
      lineStartIdx = Math.max(0, Math.min(modal.scrollOffset, this.modalMaxScroll));
      const slice = displayLines.slice(lineStartIdx, lineStartIdx + linesRows);
      for (const line of slice) {
        frameParts.push(moveTo(curRow, left) + paintRow(styleModalLine(line)));
        curRow += 1;
      }
      if (hasItems) {
        frameParts.push(moveTo(curRow, left) + paintRow(""));
        curRow += 1;
      }
    }

    if (!hasLines && !hasItems) {
      this.modalMaxScroll = 0;
      frameParts.push(moveTo(curRow, left) + paintRow(s.dim("No matching items")));
      curRow += 1;
    } else if (hasItems) {
      itemStartRow = curRow;
      if (hasLines) {
        const itemMaxScroll = Math.max(0, rawItems.length - itemsRows);
        startIdx = Math.max(
          0,
          Math.min(itemMaxScroll, modal.selectedIndex - Math.floor(itemsRows / 2))
        );
      } else {
        this.modalMaxScroll = Math.max(0, rawItems.length - itemsRows);
        startIdx = Math.max(0, Math.min(modal.scrollOffset, this.modalMaxScroll));
      }
      visibleItems = rawItems.slice(startIdx, startIdx + itemsRows);
      const labelColW = Math.min(26, Math.max(16, Math.floor(innerW * 0.34)));

      for (let i = 0; i < visibleItems.length; i++) {
        const item = visibleItems[i]!;
        if (item.isHeader) {
          frameParts.push(
            moveTo(curRow, left) + paintRow(s.bold(this.themeText(item.label)), BG_MODAL_SURFACE, false)
          );
          curRow += 1;
          continue;
        }
        const absIdx = startIdx + i;
        const isSelected = absIdx === modal.selectedIndex;
        const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

        const selectDot = isSelected ? ` ${s.bold(this.themeText("•"))} ` : "   ";
        const labelPlain = truncateByDisplayWidth(item.label, labelColW);
        const labelPadded = padDisplayEnd(labelPlain, labelColW);
        const labelStyled = isSelected
          ? s.bold(this.themeText(labelPadded))
          : this.themeText(labelPadded);

        const badgePlain = item.badge ? truncateByDisplayWidth(item.badge, 24) : "";
        const badgeW = displayWidth(badgePlain);
        const badgeStyled = !badgePlain
          ? ""
          : badgePlain.startsWith("需 ")
            ? s.yellow(badgePlain)
            : badgePlain.startsWith("✓") || badgePlain === "就绪" || badgePlain === "最新"
              ? s.green(badgePlain)
              : s.cyan(badgePlain);

        const leftWidth = 3 + labelColW + 2;
        const rightReserve = badgeW > 0 ? badgeW + 2 : 0;
        const descMaxW = Math.max(0, innerW - leftWidth - rightReserve);
        const descPlain =
          descMaxW >= 4 && item.description
            ? truncateByDisplayWidth(item.description, descMaxW)
            : "";
        const descStyled = descPlain
          ? isSelected
            ? s.brightWhite(descPlain)
            : s.light(descPlain)
          : "";

        const gapW = Math.max(0, innerW - leftWidth - displayWidth(descPlain) - badgeW);
        const rowContent =
          badgeStyled.length > 0
            ? `${selectDot}${labelStyled}  ${descStyled}${" ".repeat(gapW)}${badgeStyled}`
            : `${selectDot}${labelStyled}  ${descStyled}`;

        frameParts.push(
          moveTo(curRow, left) + paintRow(rowContent, rowBg, isSelected)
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
      } else if (modal.footerHint || (hasLines && displayLines.length > linesRows)) {
        const rangeInfo =
          hasLines && displayLines.length > linesRows
            ? `${lineStartIdx + 1}-${Math.min(displayLines.length, lineStartIdx + linesRows)}/${displayLines.length}`
            : "";
        const hintText = [modal.footerHint ?? "", rangeInfo].filter(Boolean).join(" · ");
        if (hintText) {
          frameParts.push(moveTo(curRow, left) + paintRow(s.light(hintText)));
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

  private appendPermissionPopup(
    frameParts: string[],
    cardTop: number,
    cardLeft: number,
    cardW: number,
    rows: number,
    cardHeight: number
  ): void {
    if (this.isBusy || !this.permPopupOpen || this.modalState) {
      this.lastPermPopupHitbox = undefined;
      return;
    }

    const s = this.style;
    const boxW = Math.min(40, Math.max(32, cardW - 2));
    const innerW = boxW - 4;
    const left = Math.max(2, cardLeft + cardW - boxW);
    const spaceAbove = cardTop - 2;
    const compact = spaceAbove < 12;
    const rowsPerItem = compact ? 1 : 2;
    // 顶部留白(1) + 标题行(1) + 标题下方空行(1) + 选项块(4 * rowsPerItem) + 底部留白(1)
    const boxH = 4 + PERMISSION_MENU_OPTIONS.length * rowsPerItem;
    const placeAbove = spaceAbove >= boxH || cardTop + cardHeight + boxH > rows;
    const top = placeAbove ? Math.max(2, cardTop - boxH) : cardTop + cardHeight;

    const paintRow = (
      rawInner: string,
      bgCode = BG_MODAL_SURFACE,
      selectedBar = false
    ): string => this.paintSurfaceRow(rawInner, innerW, bgCode, selectedBar);

    let curRow = top;
    // 1. 上边距
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    // 2. 主题色标题行（右对齐 esc）
    const titleLeft = s.bold(this.themeText("权限策略"));
    const titleRight = s.muted("esc");
    const titleGap = Math.max(1, innerW - displayWidth(titleLeft) - displayWidth(titleRight));
    frameParts.push(
      moveTo(curRow, left) + paintRow(`${titleLeft}${" ".repeat(titleGap)}${titleRight}`)
    );
    curRow += 1;

    // 3. 标题下方空一行
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    const itemStartRow = curRow;
    const activePerm = this.bannerInfo?.permissionMode ?? this.permissionMode;

    for (let i = 0; i < PERMISSION_MENU_OPTIONS.length; i++) {
      const opt = PERMISSION_MENU_OPTIONS[i]!;
      const isSelected = i === this.permPopupSelectedIdx;
      const isActive = opt.mode === activePerm;
      const rowBg = isSelected ? BG_MODAL_SELECTED : BG_MODAL_SURFACE;

      const labelRaw = `${opt.icon} ${opt.label}`;
      const labelStyled = isSelected
        ? s.bold(this.themeText(labelRaw))
        : this.themeText(labelRaw);
      const badgePart = opt.badge ? ` ${s.light(opt.badge)}` : "";
      const checkPart = isActive ? this.themeText("✓") : "";
      const leftText = ` ${labelStyled}${badgePart}`;

      if (compact) {
        const rightText = checkPart;
        const gap = Math.max(1, innerW - displayWidth(leftText) - displayWidth(rightText) - 1);
        frameParts.push(
          moveTo(curRow, left) +
            paintRow(`${leftText}${" ".repeat(gap)}${rightText} `, rowBg, isSelected)
        );
        curRow += 1;
      } else {
        const gap = Math.max(1, innerW - displayWidth(leftText) - displayWidth(checkPart) - 1);
        frameParts.push(
          moveTo(curRow, left) +
            paintRow(`${leftText}${" ".repeat(gap)}${checkPart} `, rowBg, isSelected)
        );
        curRow += 1;
        const descText = `   ${truncateByDisplayWidth(opt.description, Math.max(12, innerW - 4))}`;
        frameParts.push(
          moveTo(curRow, left) +
            paintRow(isSelected ? s.brightWhite(descText) : s.light(descText), rowBg, isSelected)
        );
        curRow += 1;
      }
    }

    // 4. 底部边距
    frameParts.push(moveTo(curRow, left) + paintRow(""));
    curRow += 1;

    this.lastPermPopupHitbox = {
      left,
      top,
      width: boxW,
      height: curRow - top,
      itemStartRow,
      rowsPerItem,
      options: PERMISSION_MENU_OPTIONS
    };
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
      const descStyled = isSelected ? s.brightWhite(descTrunc) : s.light(descTrunc);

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

  private formatPermissionBadge(): string {
    const s = this.style;
    const perm = this.bannerInfo?.permissionMode ?? this.permissionMode;
    const opt = PERMISSION_MENU_OPTIONS.find((o) => o.mode === perm) ?? PERMISSION_MENU_OPTIONS[0]!;
    const caret = this.permPopupOpen ? "▴" : "▾";
    if (this.permPopupOpen) {
      return this.themeText(`${opt.icon} ${opt.label} ${caret}`);
    }
    switch (perm) {
      case "ask":
        return `${s.dim(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
      case "auto-safe":
        return `${s.green(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
      case "allow-all":
        return `${s.yellow(opt.icon)} ${s.brightWhite(opt.label)} ${s.dim(caret)}`;
      case "deny-all":
        return `${s.dim(`${opt.icon} ${opt.label} ${caret}`)}`;
    }
  }

  private buildInputCardLines(
    cardWidth: number,
    info: BannerInfo | undefined,
    placeholderText: string
  ): {
    cardLines: string[];
    cursorColOffset: number;
    permOffset?: number | undefined;
    permWidth: number;
  } {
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
    const showToolInCard = !this.isSidebarVisible();
    const metaLeft = showToolInCard
      ? ` ${modeLabel} ${s.gray("·")} ${s.brightWhite(modelName)} ${s.gray("·")} ${s.accent(`${toolCount} tools`)}`
      : ` ${modeLabel} ${s.gray("·")} ${s.brightWhite(modelName)}`;

    const permBadge = this.formatPermissionBadge();
    const permWidth = displayWidth(permBadge);
    const metaLeftWidth = displayWidth(metaLeft);
    let metaContent = metaLeft;
    let permOffset: number | undefined;

    if (metaLeftWidth + 2 + permWidth + 1 <= innerWidth) {
      const gap = innerWidth - metaLeftWidth - permWidth - 1;
      metaContent = `${metaLeft}${" ".repeat(gap)}${permBadge} `;
      // cardRow 输出 `▌ ` (2 列) + content
      permOffset = 2 + metaLeftWidth + gap;
    }

    return {
      cardLines: [
        s.cardHalfTop(innerWidth, barColor),
        s.cardRow(barColor, row2Content, innerWidth),
        s.cardRow(barColor, "", innerWidth),
        s.cardRow(barColor, metaContent, innerWidth),
        s.cardHalfBottom(innerWidth, barColor)
      ],
      cursorColOffset,
      permOffset,
      permWidth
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
            const isExpandable = Boolean(
              entry.fullOutput && (entry.fullOutput.includes("\n") || entry.fullOutput.length > 72)
            );
            if (isExpandable && entry.collapsed === false && entry.fullOutput) {
              const rawLines = entry.fullOutput.replace(/\r\n/g, "\n").split("\n");
              const maxExpandedLines = 40;
              const bodyLines = rawLines
                .slice(0, maxExpandedLines)
                .flatMap((l) => (l === "" ? [""] : wrapDisplayLines(l, Math.max(20, maxWidth - 8))));
              lines.push(
                `  ${s.gray("├─")} ${icon}${elapsedText} ${s.gray("[Ctrl+O 收起]")}`
              );
              for (const bLine of bodyLines) {
                const styled = entry.status === "ok" ? s.dim(bLine) : s.red(bLine);
                lines.push(`  ${s.gray("│")}  ${styled}`);
              }
              const tailNote =
                rawLines.length > maxExpandedLines
                  ? `... (共 ${rawLines.length} 行，已截断)`
                  : "end";
              lines.push(`  ${s.gray("╰─")} ${s.gray(tailNote)}`);
            } else {
              const previewStyled =
                entry.status === "ok"
                  ? s.dim(entry.resultPreview ?? "done")
                  : s.red(entry.resultPreview ?? "failed");
              const toggleHint = isExpandable ? ` ${s.gray("[Ctrl+O 展开]")}` : "";
              lines.push(`  ${s.gray("╰─")} ${icon} ${previewStyled}${elapsedText}${toggleHint}`);
            }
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
  if (text.includes("\x1b")) {
    return truncateStyled(text, maxWidth);
  }
  if (displayWidth(text) <= maxWidth) {
    return text;
  }
  if (maxWidth <= 3) {
    return text.slice(0, Math.max(0, maxWidth));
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
