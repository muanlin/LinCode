/**
 * LinCode Official Plugin (cli-tui) - 鼠标命中检测纯函数 (hit-test.ts)
 */

import { displayWidth } from "./ansi.ts";
import type {
  HitTestResult,
  InputHitbox,
  ModalHitbox,
  PermPopupHitbox,
  PopupHitbox,
  PromptDockHitbox,
  SidebarHitbox,
  TranscriptReasoningHitbox,
  TranscriptToolGroupHitbox,
  TranscriptToolHitbox
} from "./renderer-types.ts";

export interface TuiTranscriptArea {
  startRow: number;
  endRow: number;
  startCol: number;
  maxCols: number;
  startIdx: number;
}

export interface TuiHitboxSnapshot {
  modal: ModalHitbox | undefined;
  permPopup: PermPopupHitbox | undefined;
  popup: PopupHitbox | undefined;
  dock: PromptDockHitbox | undefined;
  input: InputHitbox | undefined;
  sidebar: SidebarHitbox | undefined;
  reasoningHitboxes: readonly TranscriptReasoningHitbox[];
  toolGroupHitboxes: readonly TranscriptToolGroupHitbox[];
  toolHitboxes: readonly TranscriptToolHitbox[];
  jumpLatest: { row: number; left: number; right: number } | undefined;
}

export function resolveInputCursorHit(
  x: number,
  y: number,
  input: InputHitbox | undefined
): number | undefined {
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

export function resolveTranscriptPointHit(
  x: number,
  y: number,
  area: TuiTranscriptArea | undefined,
  renderedLines: readonly string[]
): { line: number; col: number } | undefined {
  if (!area || renderedLines.length === 0) {
    return undefined;
  }
  if (y < area.startRow || y > area.endRow || x < 1 || x > area.startCol + area.maxCols) {
    return undefined;
  }
  const absLine = Math.max(
    0,
    Math.min(renderedLines.length - 1, area.startIdx + (y - area.startRow))
  );
  const col = Math.max(0, Math.min(area.maxCols, x - area.startCol));
  return { line: absLine, col };
}

export function resolveTuiHitTest(
  x: number,
  y: number,
  snapshot: TuiHitboxSnapshot
): HitTestResult {
  const modal = snapshot.modal;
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

  const permPopup = snapshot.permPopup;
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

  const popup = snapshot.popup;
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

  const dock = snapshot.dock;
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

  const input = snapshot.input;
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
    return { target: "input", cursorIndex: resolveInputCursorHit(x, y, input) ?? 0 };
  }

  const sidebar = snapshot.sidebar;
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

  for (const header of snapshot.reasoningHitboxes) {
    if (y === header.row && x >= header.left && x <= header.right) {
      return { target: "transcript_reasoning", entryIndex: header.entryIndex };
    }
  }

  for (const groupHit of snapshot.toolGroupHitboxes) {
    if (y === groupHit.row && x >= groupHit.left && x <= groupHit.right) {
      return { target: "transcript_tool_group", groupId: groupHit.groupId };
    }
  }

  for (const toolHit of snapshot.toolHitboxes) {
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
    snapshot.jumpLatest &&
    y === snapshot.jumpLatest.row &&
    x >= snapshot.jumpLatest.left &&
    x <= snapshot.jumpLatest.right
  ) {
    return { target: "jump_latest" };
  }

  return { target: "outside" };
}
