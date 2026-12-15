/**
 * LinCode Official Plugin (cli-tui) - 系统剪贴板写入与终端选区文本切片/高亮辅助
 */

import { spawn } from "node:child_process";
import { displayWidth, stripAnsi } from "./ansi.ts";

export interface ClipboardOutput {
  isTTY?: boolean | undefined;
  write(chunk: string): void;
}

/**
 * 将纯文本写入系统剪贴板：
 * 1. TTY 下发送 OSC 52（兼容现代终端与 SSH 会话）；
 * 2. 非测试环境下异步调用系统剪贴板命令（Windows PowerShell UTF-8 / macOS pbcopy / Linux wl-copy/xclip）。
 */
export function copyTextToClipboard(text: string, out?: ClipboardOutput): boolean {
  if (text.length === 0) {
    return false;
  }

  if (out?.isTTY) {
    try {
      const encoded = Buffer.from(text, "utf8").toString("base64");
      out.write(`\x1b]52;c;${encoded}\x07`);
    } catch {
      // 忽略写入异常
    }
  }

  if (process.env["NODE_TEST_CONTEXT"] !== undefined) {
    return true;
  }

  const runPipe = (cmd: string, args: readonly string[]): boolean => {
    try {
      const child = spawn(cmd, args, {
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true
      });
      child.on("error", () => {
        // 忽略缺失命令错误
      });
      child.stdin?.end(text, "utf8");
      child.unref();
      return true;
    } catch {
      return false;
    }
  };

  if (process.platform === "win32") {
    return runPipe("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"
    ]);
  }
  if (process.platform === "darwin") {
    return runPipe("pbcopy", []);
  }
  return (
    runPipe("wl-copy", []) ||
    runPipe("xclip", ["-selection", "clipboard"]) ||
    runPipe("xsel", ["--clipboard", "--input"])
  );
}

/**
 * 按终端显示列范围 [startCol, endCol) 从带 ANSI 的行中提取纯文本。
 */
export function slicePlainTextByDisplayCols(
  styledLine: string,
  startCol: number,
  endCol: number
): string {
  const plain = stripAnsi(styledLine);
  if (plain.length === 0 || endCol <= startCol) {
    return "";
  }
  const safeStart = Math.max(0, startCol);
  let col = 0;
  let out = "";
  for (const ch of plain) {
    const cw = ch === "\t" ? 2 : displayWidth(ch);
    const charEnd = col + Math.max(1, cw);
    if (charEnd > safeStart && col < endCol) {
      out += ch;
    }
    col = charEnd;
    if (col >= endCol) {
      break;
    }
  }
  return out;
}

const BG_SELECTION = "\x1b[48;5;25;38;5;255m";

/**
 * 在保留原行样式的前提下，为 [startCol, endCol) 显示列区间叠加选区高亮背景。
 */
export function highlightStyledLineByDisplayCols(
  styledLine: string,
  startCol: number,
  endCol: number,
  colorEnabled: boolean
): string {
  if (!colorEnabled || endCol <= startCol || styledLine.length === 0) {
    return styledLine;
  }
  const safeStart = Math.max(0, startCol);
  let col = 0;
  let inSel = false;
  let out = "";
  let i = 0;

  while (i < styledLine.length) {
    if (styledLine[i] === "\x1b" && styledLine[i + 1] === "[") {
      const mIdx = styledLine.indexOf("m", i + 2);
      if (mIdx !== -1) {
        const seq = styledLine.slice(i, mIdx + 1);
        out += seq;
        if (inSel) {
          out += BG_SELECTION;
        }
        i = mIdx + 1;
        continue;
      }
    }

    const cp = styledLine.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const cw = ch === "\t" ? 2 : Math.max(1, displayWidth(ch));
    const charEnd = col + cw;
    const shouldSel = charEnd > safeStart && col < endCol;

    if (shouldSel && !inSel) {
      out += BG_SELECTION;
      inSel = true;
    } else if (!shouldSel && inSel) {
      out += "\x1b[0m";
      inSel = false;
    }
    out += ch;
    col = charEnd;
    i += ch.length;
  }

  if (inSel) {
    out += "\x1b[0m";
  }
  return out;
}
