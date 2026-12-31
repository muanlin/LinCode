/**
 * LinCode Official Plugin (cli-tui) - 底部交互卡片 (PromptDock) 与忙时律动条渲染纯函数
 */

import { displayWidth, type AnsiStyle } from "./ansi.ts";
import {
  PULSE_GLYPHS,
  computePulseLevels,
  sliceTailByWidth,
  truncateByDisplayWidth,
  truncatePlain,
  type PromptDockState
} from "./renderer-types.ts";

export interface BuildPromptDockOptions {
  style: AnsiStyle;
  cardW: number;
  state: PromptDockState;
  totalRows: number;
  themeBarCode: string;
  themeText: (text: string) => string;
}

export function formatDockFooterHint(style: AnsiStyle, hint: string): string {
  return hint
    .split("  ")
    .map((part) => {
      const spaceIdx = part.indexOf(" ");
      if (spaceIdx === -1) {
        return style.dim(part);
      }
      const keyPart = part.slice(0, spaceIdx);
      const descPart = part.slice(spaceIdx + 1);
      return `${style.brightWhite(keyPart)} ${style.dim(descPart)}`;
    })
    .join("  ");
}

/** 往返律动方块：头部大方块，尾迹体积递减，空槽灰点 */
export function buildBusyPulseBar(
  style: AnsiStyle,
  spinnerFrame: number,
  themeText: (text: string) => string
): string {
  return computePulseLevels(spinnerFrame)
    .map((level) => {
      const glyph = PULSE_GLYPHS[level] ?? PULSE_GLYPHS[0];
      if (level === 0) {
        return style.gray(glyph);
      }
      return level === 3 ? style.bold(themeText(glyph)) : themeText(glyph);
    })
    .join("");
}

export function buildPromptDockLines(opts: BuildPromptDockOptions): {
  lines: string[];
  optionRelRows: Array<{ relRow: number; index: number }>;
  cursorRelRow?: number | undefined;
  cursorColOffset?: number | undefined;
} {
  const { style: s, cardW, state, totalRows, themeBarCode, themeText } = opts;
  const innerW = Math.max(20, cardW - 3);
  const barColor = state.kind === "approval" ? "38;5;214" : themeBarCode;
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
      ? s.bold(themeText(`${numPrefix}${checkPrefix}${opt.label}`))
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
  pushRow(formatDockFooterHint(s, state.footerHint));
  lines.push(s.cardHalfBottom(innerW, barColor));
  return { lines, optionRelRows, cursorRelRow, cursorColOffset };
}
