/**
 * LinCode Official Plugin (cli-tui) - Logo、输入框卡片、对话消息流与横幅渲染
 */

import type { PermissionPolicyMode } from "../../contracts/services.ts";
import { APP_VERSION } from "../../version.ts";
import { displayWidth, padDisplayEnd, wrapDisplayLines, type AnsiStyle } from "./ansi.ts";
import {
  PERMISSION_MENU_OPTIONS,
  SPINNER_FRAMES,
  formatModelDisplayName,
  formatThinkingLevelLabel,
  sliceTailByWidth,
  truncateByDisplayWidth,
  truncateStyled,
  type BannerInfo,
  type TranscriptEntry,
  type TurnSummary
} from "./renderer-types.ts";

export function buildBigLogoLines(style: AnsiStyle): string[] {
  const linGlyphs = [
    ["MM....", "MM....", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "SSMMSS", "..MM..", "..MM..", "..MM..", "..MM..", "SSMMSS", "MMMMMM"],
    ["MM..MM", "MMM.MM", "MMMMMM", "MM.MMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM"]
  ];

  const codeGlyphs = [
    ["MMMMMM", "MMSSSS", "MM....", "MM....", "MM....", "MM....", "MMSSSS", "MMMMMM"],
    ["MMMMMM", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMMM"],
    ["MMMMM.", "MMSSMM", "MM..MM", "MM..MM", "MM..MM", "MM..MM", "MMSSMM", "MMMMM."],
    ["MMMMMM", "MMSSSS", "MM....", "MMMMM.", "MMSSSS", "MM....", "MMSSSS", "MMMMMM"]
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
            seg += style.pixel(fgMain, null, "█");
          } else if (t === "S" && b === "S") {
            seg += style.pixel(fgShadow, null, "█");
          } else if (t === "M" && b === "S") {
            seg += style.pixel(fgMain, bgShadow, "▀");
          } else if (t === "S" && b === "M") {
            seg += style.pixel(fgMain, bgShadow, "▄");
          } else if (t === "M" && b === ".") {
            seg += style.pixel(fgMain, null, "▀");
          } else if (t === "." && b === "M") {
            seg += style.pixel(fgMain, null, "▄");
          } else if (t === "S" && b === ".") {
            seg += style.pixel(fgShadow, null, "▀");
          } else if (t === "." && b === "S") {
            seg += style.pixel(fgShadow, null, "▄");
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

export function formatPermissionBadge(params: {
  style: AnsiStyle;
  perm: PermissionPolicyMode;
  permPopupOpen: boolean;
  themeText: (text: string) => string;
}): string {
  const s = params.style;
  const opt =
    PERMISSION_MENU_OPTIONS.find((o) => o.mode === params.perm) ?? PERMISSION_MENU_OPTIONS[0]!;
  const caret = params.permPopupOpen ? "▴" : "▾";
  if (params.permPopupOpen) {
    return params.themeText(`${opt.icon} ${opt.label} ${caret}`);
  }
  switch (params.perm) {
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

export function buildInputCardLines(params: {
  style: AnsiStyle;
  cardWidth: number;
  info: BannerInfo | undefined;
  placeholderText: string;
  isBusy: boolean;
  inputText: string;
  inputCursor: number;
  isBuildMode: boolean;
  themeBarCode: string;
  themeText: (text: string) => string;
  sidebarVisible: boolean;
  permissionMode: PermissionPolicyMode;
  permPopupOpen: boolean;
}): {
  cardLines: string[];
  cursorColOffset: number;
  permOffset?: number | undefined;
  permWidth: number;
  thinkingOffset?: number | undefined;
  thinkingWidth: number;
} {
  const s = params.style;
  const innerWidth = Math.max(20, params.cardWidth - 3);

  let row2Content = "";
  let cursorColOffset = 3;

  if (params.isBusy) {
    row2Content = ` ${s.dim("生成中... 按 Ctrl+C 取消")}`;
  } else if (params.inputText.length === 0) {
    row2Content = ` ${s.dim(params.placeholderText)}`;
  } else {
    const maxInputWidth = Math.max(10, innerWidth - 2);
    const beforeCursor = params.inputText.slice(0, params.inputCursor);
    const afterCursor = params.inputText.slice(params.inputCursor);
    let displayInput = params.inputText;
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

  const modelName = formatModelDisplayName(params.info?.modelName ?? "LinCode");
  const barColor = params.themeBarCode;
  const modeLabel = params.themeText(params.isBuildMode ? "Build" : "Plan");
  const thinking = formatThinkingLevelLabel(params.info?.thinkingLevel);
  const thinkingBadge = thinking.isDefault ? s.muted(thinking.text) : s.accent(thinking.text);
  const leftPrefix = ` ${modeLabel} ${s.gray("·")} ${s.brightWhite(modelName)} ${s.gray("·")} `;
  const thinkingOffset = 2 + displayWidth(leftPrefix);
  const thinkingWidth = displayWidth(thinkingBadge);
  const metaLeft = `${leftPrefix}${thinkingBadge}`;

  const permBadge = formatPermissionBadge({
    style: s,
    perm: params.info?.permissionMode ?? params.permissionMode,
    permPopupOpen: params.permPopupOpen,
    themeText: params.themeText
  });
  const permWidth = displayWidth(permBadge);
  const metaLeftWidth = displayWidth(metaLeft);
  let metaContent = metaLeft;
  let permOffset: number | undefined;

  if (metaLeftWidth + 2 + permWidth + 1 <= innerWidth) {
    const gap = innerWidth - metaLeftWidth - permWidth - 1;
    metaContent = `${metaLeft}${" ".repeat(gap)}${permBadge} `;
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
    permWidth,
    thinkingOffset,
    thinkingWidth
  };
}

export function formatTurnSummaryLine(
  style: AnsiStyle,
  summary: TurnSummary,
  elapsedSec: string
): string {
  const s = style;
  const modeBadge = summary.mode === "plan" ? s.blue("Plan") : s.purple("Build");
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

export function buildTranscriptLines(params: {
  style: AnsiStyle;
  entries: readonly TranscriptEntry[];
  maxWidth: number;
  themeBarCode: string;
  spinnerFrame: number;
  thinkingStartMs: number;
}): string[] {
  const s = params.style;
  const lines: string[] = [];

  for (const entry of params.entries) {
    switch (entry.kind) {
      case "user": {
        const panelInner = Math.max(20, params.maxWidth - 3);
        const wrapped = wrapDisplayLines(entry.text, panelInner - 1);
        const barColor = params.themeBarCode;
        lines.push(s.cardHalfTop(panelInner, barColor));
        for (const wLine of wrapped) {
          lines.push(s.cardRow(barColor, ` ${s.brightWhite(wLine)}`, panelInner));
        }
        lines.push(s.cardHalfBottom(panelInner, barColor));
        lines.push("");
        break;
      }
      case "thinking": {
        const frame = SPINNER_FRAMES[params.spinnerFrame % SPINNER_FRAMES.length]!;
        const sec = Math.max(0, Math.floor((Date.now() - params.thinkingStartMs) / 1000));
        const label = entry.step > 1 ? `Thinking (step ${entry.step})...` : "Thinking...";
        lines.push(`${s.accent(frame)} ${s.dim(`${label} ${sec}s`)}`);
        lines.push("");
        break;
      }
      case "assistant": {
        const wrapped = wrapDisplayLines(entry.text, params.maxWidth - 3);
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
              .flatMap((l) =>
                l === "" ? [""] : wrapDisplayLines(l, Math.max(20, params.maxWidth - 8))
              );
            lines.push(`  ${s.gray("├─")} ${icon}${elapsedText} ${s.gray("[Ctrl+O 收起]")}`);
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
        lines.push(formatTurnSummaryLine(s, entry.summary, entry.elapsedSec));
        lines.push("");
        break;
      }
      case "info": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 3)) {
          lines.push(`${s.cyan("ℹ")} ${line}`);
        }
        break;
      }
      case "warning": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 3)) {
          lines.push(`${s.yellow("⚠")} ${s.yellow(line)}`);
        }
        break;
      }
      case "error": {
        for (const line of wrapDisplayLines(entry.text, params.maxWidth - 8)) {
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

export function buildBoxBannerText(style: AnsiStyle, cols: number, info: BannerInfo): string {
  const s = style;
  const w = Math.max(54, Math.min(82, cols - 2));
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
  return lines.join("\n") + "\n\n";
}

export function summarizeSessionTitle(rawInput: string): string {
  const normalized = rawInput.replace(/\s+/g, " ").trim();
  if (normalized === "") {
    return "New Session";
  }
  return truncateByDisplayWidth(normalized, 40);
}
