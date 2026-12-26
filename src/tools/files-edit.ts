/**
 * LinCode - P11-2 局部精确编辑工具 (edit_file)
 *
 * 支持基于 search/replace 的精确局部替换、唯一性校验、行号与 Diff 预览，
 * 并严格复用共享路径安全守卫 (path-guard)。
 */

import { readFile, stat } from "node:fs/promises";
import type { FileChangeDiffRecord, LspDiagnosticsService } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { atomicWriteTextFile } from "./atomic-write.ts";
import { countDiffStats, formatUnifiedDiff } from "./diff.ts";
import { formatPostEditDiagnostics, type PostEditDiagnosticsMode } from "./post-edit-diagnostics.ts";
import { resolveSafeExistingPath } from "../core/path-guard.ts";

export interface FilesEditOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  maxFileBytes?: number | undefined;
  lspDiagnostics?: LspDiagnosticsService | undefined;
  postEditDiagnostics?: PostEditDiagnosticsMode | undefined;
  onFileEdited?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

const DEFAULT_MAX_FILE_BYTES = 1_048_576;

export interface AppliedEditPreview {
  nextContent: string;
  replacements: number;
  startLine: number;
  endLine: number;
  diffLines: string[];
}

export interface EditOperation {
  target: string;
  replacement: string;
  replaceAll?: boolean | undefined;
}

export interface AppliedBatchEditPreview {
  nextContent: string;
  editCount: number;
  replacements: number;
  diffLines: string[];
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function dominantEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function splitLinesWithOffsets(text: string): Array<{ text: string; start: number; end: number }> {
  const result: Array<{ text: string; start: number; end: number }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const lf = text.indexOf("\n", cursor);
    if (lf === -1) {
      result.push({ text: text.slice(cursor), start: cursor, end: text.length });
      break;
    }
    const lineEnd = lf > cursor && text[lf - 1] === "\r" ? lf - 1 : lf;
    result.push({ text: text.slice(cursor, lineEnd), start: cursor, end: lineEnd });
    cursor = lf + 1;
  }
  return result;
}

function commonIndentPrefix(lines: readonly string[]): string {
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 0) return "";
  let prefix = /^[\t ]*/.exec(nonEmpty[0]!)?.[0] ?? "";
  for (let i = 1; i < nonEmpty.length; i += 1) {
    const indent = /^[\t ]*/.exec(nonEmpty[i]!)?.[0] ?? "";
    let len = 0;
    const maxLen = Math.min(prefix.length, indent.length);
    while (len < maxLen && prefix[len] === indent[len]) len += 1;
    prefix = prefix.slice(0, len);
    if (prefix === "") break;
  }
  return prefix;
}

function dedentLines(lines: readonly string[]): { dedented: string[]; baseIndent: string } {
  const baseIndent = commonIndentPrefix(lines);
  const dedented = lines.map((line) =>
    line.trim().length === 0 ? "" : line.slice(baseIndent.length).trimEnd()
  );
  return { dedented, baseIndent };
}

function reindentReplacement(
  replacement: string,
  targetBaseIndent: string,
  fileBaseIndent: string,
  eol: "\r\n" | "\n"
): string {
  const lines = replacement.split(/\r?\n/);
  return lines
    .map((line) => {
      if (line.trim().length === 0) return "";
      if (targetBaseIndent.length > 0 && line.startsWith(targetBaseIndent)) {
        return fileBaseIndent + line.slice(targetBaseIndent.length);
      }
      if (targetBaseIndent.length === 0) {
        return fileBaseIndent + line;
      }
      return line;
    })
    .join(eol);
}

interface MatchedSpan {
  start: number;
  end: number;
  replacementText: string;
}

function findTrimEndMatches(
  original: string,
  target: string,
  replacement: string,
  eol: "\r\n" | "\n"
): MatchedSpan[] {
  const origLines = splitLinesWithOffsets(original);
  const targetLines = target.split(/\r?\n/);
  if (target.endsWith("\n") && targetLines.length > 1 && targetLines[targetLines.length - 1] === "") {
    targetLines.pop();
  }
  if (targetLines.length === 0 || targetLines.length > origLines.length) return [];

  const normalizedReplacement = replacement.replace(/\r?\n/g, eol);
  const spans: MatchedSpan[] = [];
  for (let i = 0; i <= origLines.length - targetLines.length; i += 1) {
    let matched = true;
    for (let j = 0; j < targetLines.length; j += 1) {
      if (origLines[i + j]!.text.trimEnd() !== targetLines[j]!.trimEnd()) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const start = origLines[i]!.start;
      const end = origLines[i + targetLines.length - 1]!.end;
      spans.push({ start, end, replacementText: normalizedReplacement });
      i += targetLines.length - 1;
    }
  }
  return spans;
}

function findIndentationFlexibleMatches(
  original: string,
  target: string,
  replacement: string,
  eol: "\r\n" | "\n"
): MatchedSpan[] {
  const origLines = splitLinesWithOffsets(original);
  const targetLines = target.split(/\r?\n/);
  if (target.endsWith("\n") && targetLines.length > 1 && targetLines[targetLines.length - 1] === "") {
    targetLines.pop();
  }
  const nonEmptyCount = targetLines.filter((l) => l.trim().length > 0).length;
  if (nonEmptyCount < 2 || targetLines.length > origLines.length) return [];

  const targetNorm = dedentLines(targetLines);
  const spans: MatchedSpan[] = [];
  for (let i = 0; i <= origLines.length - targetLines.length; i += 1) {
    const windowTexts = origLines.slice(i, i + targetLines.length).map((l) => l.text);
    const windowNorm = dedentLines(windowTexts);
    let matched = true;
    for (let j = 0; j < targetLines.length; j += 1) {
      if (windowNorm.dedented[j] !== targetNorm.dedented[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      const start = origLines[i]!.start;
      const end = origLines[i + targetLines.length - 1]!.end;
      const adjustedReplacement = reindentReplacement(
        replacement,
        targetNorm.baseIndent,
        windowNorm.baseIndent,
        eol
      );
      spans.push({ start, end, replacementText: adjustedReplacement });
      i += targetLines.length - 1;
    }
  }
  return spans;
}

function applySpans(original: string, spans: readonly MatchedSpan[]): string {
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += original.slice(cursor, span.start) + span.replacementText;
    cursor = span.end;
  }
  return out + original.slice(cursor);
}

/**
 * 在文本中应用精确字符串替换（失败时保守回退至行尾空白忽略与多行缩进弹性匹配），
 * 并返回替换结果、首处行号范围及 Diff 预览。
 */
export function applyTextEdit(
  original: string,
  target: string,
  replacement: string,
  replaceAll = false
): AppliedEditPreview {
  if (target === "") {
    throw new Error("参数校验失败: target 不能为空字符串");
  }
  if (target === replacement) {
    throw new Error("编辑失败: target 与 replacement 完全相同（无实际修改）");
  }

  let effectiveTarget = target;
  let effectiveReplacement = replacement;
  let count = countOccurrences(original, effectiveTarget);

  // 若原文件使用 CRLF 而模型传入 LF，自动适配并保留文件原有换行风格
  if (count === 0 && original.includes("\r\n") && !target.includes("\r\n")) {
    const crlfTarget = target.replace(/\n/g, "\r\n");
    const crlfCount = countOccurrences(original, crlfTarget);
    if (crlfCount > 0) {
      effectiveTarget = crlfTarget;
      effectiveReplacement = replacement.replace(/\r?\n/g, "\r\n");
      count = crlfCount;
    }
  }

  if (count === 0) {
    const eol = dominantEol(original);
    // 回退 1：仅忽略行尾空白的逐行匹配（保留前导缩进）
    const trimEndSpans = findTrimEndMatches(original, target, replacement, eol);
    if (trimEndSpans.length > 0) {
      if (trimEndSpans.length > 1 && !replaceAll) {
        throw new Error(
          `编辑失败: target 在文件中出现 ${trimEndSpans.length} 次（非唯一）。请补充更多上下文，或设置 replaceAll=true`
        );
      }
      const chosen = replaceAll ? trimEndSpans : [trimEndSpans[0]!];
      const nextContent = applySpans(original, chosen);
      const startLine = original.slice(0, chosen[0]!.start).split(/\r?\n/).length;
      const replacedLineCount = chosen[0]!.replacementText.split(/\r?\n/).length;
      return {
        nextContent,
        replacements: chosen.length,
        startLine,
        endLine: startLine + Math.max(0, replacedLineCount - 1),
        diffLines: formatUnifiedDiff(original, nextContent, 30)
      };
    }

    // 回退 2：多行块缩进弹性匹配（仅在非 replaceAll 且全局唯一命中时生效）
    if (!replaceAll) {
      const indentSpans = findIndentationFlexibleMatches(original, target, replacement, eol);
      if (indentSpans.length > 1) {
        throw new Error(
          `编辑失败: target 在文件中出现 ${indentSpans.length} 次（非唯一）。请补充更多上下文`
        );
      }
      if (indentSpans.length === 1) {
        const span = indentSpans[0]!;
        const nextContent = applySpans(original, indentSpans);
        const startLine = original.slice(0, span.start).split(/\r?\n/).length;
        const replacedLineCount = span.replacementText.split(/\r?\n/).length;
        return {
          nextContent,
          replacements: 1,
          startLine,
          endLine: startLine + Math.max(0, replacedLineCount - 1),
          diffLines: formatUnifiedDiff(original, nextContent, 30)
        };
      }
    }

    const hint = findClosestLineHint(original, target);
    throw new Error(`编辑失败: 未在目标文件中找到匹配的 target 内容${hint ? `（${hint}）` : ""}`);
  }
  if (count > 1 && !replaceAll) {
    throw new Error(
      `编辑失败: target 在文件中出现 ${count} 次（非唯一）。请补充更多上下文，或设置 replaceAll=true`
    );
  }

  const firstIdx = original.indexOf(effectiveTarget);
  const startLine = original.slice(0, firstIdx).split(/\r?\n/).length;
  const replacedLineCount = effectiveReplacement.split(/\r?\n/).length;
  const endLine = startLine + Math.max(0, replacedLineCount - 1);

  const nextContent = replaceAll
    ? original.split(effectiveTarget).join(effectiveReplacement)
    : original.slice(0, firstIdx) +
      effectiveReplacement +
      original.slice(firstIdx + effectiveTarget.length);

  const diffLines = formatUnifiedDiff(original, nextContent, 30);

  return {
    nextContent,
    replacements: replaceAll ? count : 1,
    startLine,
    endLine,
    diffLines
  };
}

/** 解析并校验 edits 数组，供工具执行与审批 Diff 预览共用 */
export function parseEditOperations(raw: unknown): EditOperation[] {
  if (!Array.isArray(raw)) {
    throw new Error("参数校验失败: edits 必须是非空数组");
  }
  if (raw.length === 0) {
    throw new Error("参数校验失败: edits 不能为空数组");
  }
  return raw.map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`参数校验失败: edits[${index}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key !== "target" && key !== "replacement" && key !== "replaceAll") {
        throw new Error(`参数校验失败: edits[${index}] 存在未知字段 '${key}'`);
      }
    }
    const target = record["target"];
    const replacement = record["replacement"];
    const replaceAll = record["replaceAll"] ?? false;
    if (typeof target !== "string" || target.length === 0) {
      throw new Error(`参数校验失败: edits[${index}].target 必须是非空字符串`);
    }
    if (typeof replacement !== "string") {
      throw new Error(`参数校验失败: edits[${index}].replacement 必须是字符串`);
    }
    if (typeof replaceAll !== "boolean") {
      throw new Error(`参数校验失败: edits[${index}].replaceAll 必须是布尔值`);
    }
    return { target, replacement, replaceAll };
  });
}

/** 按顺序在内存中应用多处编辑；任一处失败整批中止，不产生任何写盘副作用 */
export function applyTextEdits(original: string, edits: readonly EditOperation[]): AppliedBatchEditPreview {
  if (edits.length === 0) {
    throw new Error("参数校验失败: edits 不能为空数组");
  }
  let content = original;
  let replacements = 0;
  for (const [index, edit] of edits.entries()) {
    try {
      const applied = applyTextEdit(content, edit.target, edit.replacement, edit.replaceAll === true);
      content = applied.nextContent;
      replacements += applied.replacements;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`批量编辑第 ${index + 1} 处失败: ${message}`);
    }
  }
  return {
    nextContent: content,
    editCount: edits.length,
    replacements,
    diffLines: formatUnifiedDiff(original, content, 30)
  };
}

function bigramSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < left.length - 1; i += 1) {
    const gram = left.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < right.length - 1; i += 1) {
    const gram = right.slice(i, i + 2);
    const remaining = counts.get(gram) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(gram, remaining - 1);
    }
  }
  return (2 * overlap) / (left.length - 1 + (right.length - 1));
}

function findClosestLineHint(original: string, target: string): string | undefined {
  const targetLines = target
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (targetLines.length === 0) return undefined;
  // 取 target 中最长的行作为锚点，兼顾非 ASCII 内容
  const anchor = targetLines.reduce((longest, line) =>
    line.length > longest.length ? line : longest
  );
  const sourceLines = original.split(/\r?\n/);
  let best: { line: number; text: string; similarity: number } | undefined;
  for (const [index, rawLine] of sourceLines.entries()) {
    const text = rawLine.trim();
    if (text === "") continue;
    const similarity = bigramSimilarity(text.slice(0, 240), anchor.slice(0, 240));
    if (best === undefined || similarity > best.similarity) {
      best = { line: index + 1, text, similarity };
    }
  }
  if (best === undefined || best.similarity < 0.45) return undefined;
  const preview = best.text.length > 120 ? `${best.text.slice(0, 120)}…` : best.text;
  return `最相近片段位于 L${best.line}: ${preview}`;
}

/**
 * 供策略审批弹窗调用：读取当前文件并生成待审批的局部编辑 Diff 预览。
 * 同时兼容单点替换参数与多点 edits 数组。
 */
export async function buildEditDiffPreview(
  rootDir: string,
  targetPath: string,
  target: string,
  replacement: string,
  replaceAll?: boolean
): Promise<string[]>;
export async function buildEditDiffPreview(
  rootDir: string,
  targetPath: string,
  edits: readonly EditOperation[]
): Promise<string[]>;
export async function buildEditDiffPreview(
  rootDir: string,
  targetPath: string,
  targetOrEdits: string | readonly EditOperation[],
  replacement?: string,
  replaceAll = false
): Promise<string[]> {
  try {
    const safePath = await resolveSafeExistingPath(rootDir, targetPath);
    const original = await readFile(safePath, "utf-8");
    if (typeof targetOrEdits === "string") {
      return applyTextEdit(original, targetOrEdits, replacement ?? "", replaceAll).diffLines;
    }
    return applyTextEdits(original, targetOrEdits).diffLines;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return [`(无法生成编辑 Diff 预览: ${msg})`];
  }
}

export function createEditFileTool(options: FilesEditOptions): ToolDefinition {
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  return {
    name: "edit_file",
    description:
      "对工作目录内已有文件执行局部精确替换（无需全量覆写，返回行号与 Diff 预览）。" +
      "单点替换使用 target/replacement；多处编辑使用 edits 数组（每项含 target/replacement/replaceAll），" +
      "整批先在内存中按顺序预检，任一处失败则整批中止不写盘，全部成功后单次原子写盘并生成合并 Diff。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对于工作目录的目标文件路径" },
        target: {
          type: "string",
          description: "要被替换的原文本片段（默认要求在文件内唯一匹配；与 edits 互斥）"
        },
        replacement: {
          type: "string",
          description: "替换后的新文本片段（传空字符串表示删除；与 edits 互斥）"
        },
        replaceAll: {
          type: "boolean",
          description: "是否替换文件内全部匹配项，默认 false（仅用于单点替换）"
        },
        edits: {
          type: "array",
          description: "可选：多处原子编辑数组，每项按顺序基于前一项结果应用；与 target/replacement 互斥",
          items: {
            type: "object",
            properties: {
              target: { type: "string", description: "要被替换的原文本片段" },
              replacement: { type: "string", description: "替换后的新文本片段" },
              replaceAll: { type: "boolean", description: "是否替换文件内全部匹配项，默认 false" }
            },
            required: ["target", "replacement"],
            additionalProperties: false
          }
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (
          key !== "path" &&
          key !== "target" &&
          key !== "replacement" &&
          key !== "replaceAll" &&
          key !== "edits"
        ) {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      const hasEdits = args["edits"] !== undefined;
      const hasSingle = args["target"] !== undefined || args["replacement"] !== undefined;
      if (hasEdits && hasSingle) {
        throw new Error("参数校验失败: target/replacement 与 edits 不能同时使用");
      }
      if (!hasEdits && !hasSingle) {
        throw new Error("参数校验失败: 必须提供 target/replacement 或 edits");
      }
      if (hasEdits && args["replaceAll"] !== undefined) {
        throw new Error("参数校验失败: 顶层 replaceAll 只能用于 target/replacement，edits 请在每项内设置");
      }

      let singleTarget = "";
      let singleReplacement = "";
      let singleReplaceAll = false;
      let edits: EditOperation[] | undefined;
      if (hasEdits) {
        edits = parseEditOperations(args["edits"]);
      } else {
        const target = args["target"];
        const replacement = args["replacement"];
        const replaceAll = args["replaceAll"] ?? false;
        if (typeof target !== "string" || target.length === 0) {
          throw new Error("参数校验失败: target 必须是非空字符串");
        }
        if (typeof replacement !== "string") {
          throw new Error("参数校验失败: replacement 必须是字符串");
        }
        if (typeof replaceAll !== "boolean") {
          throw new Error("参数校验失败: replaceAll 必须是布尔值");
        }
        singleTarget = target;
        singleReplacement = replacement;
        singleReplaceAll = replaceAll;
      }

      const safeFile = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(safeFile);
      if (!info.isFile()) {
        throw new Error(`编辑失败: 目标 '${rawPath}' 不是普通文件`);
      }
      if (info.size > maxBytes) {
        throw new Error(`编辑拒绝: 文件大小 (${info.size} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      const original = await readFile(safeFile, "utf-8");
      const applied =
        edits !== undefined
          ? applyTextEdits(original, edits)
          : applyTextEdit(original, singleTarget, singleReplacement, singleReplaceAll);
      const nextBytes = Buffer.byteLength(applied.nextContent, "utf-8");
      if (nextBytes > maxBytes) {
        throw new Error(`编辑拒绝: 修改后文件大小 (${nextBytes} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      await atomicWriteTextFile(safeFile, applied.nextContent, {
        rootDir: options.rootDir,
        workspaceStateDir: options.workspaceStateDir,
        signal,
        createBackup: true
      });

      if (options.onFileEdited) {
        const { addedLines, removedLines } = countDiffStats(applied.diffLines);
        options.onFileEdited({
          path: rawPath,
          kind: "edit",
          addedLines,
          removedLines,
          diffLines: applied.diffLines
        });
      }

      const diagSuffix = await formatPostEditDiagnostics(rawPath, options.lspDiagnostics, {
        mode: options.postEditDiagnostics,
        signal
      });
      if (edits !== undefined) {
        const batch = applied as AppliedBatchEditPreview;
        return [
          `成功编辑 ${rawPath}（共 ${batch.editCount} 处编辑，替换 ${batch.replacements} 处）`,
          ...applied.diffLines
        ].join("\n") + diagSuffix;
      }
      const single = applied as AppliedEditPreview;
      const lineInfo =
        single.startLine === single.endLine
          ? `L${single.startLine}`
          : `L${single.startLine}-L${single.endLine}`;
      return [
        `成功编辑 ${rawPath}（替换 ${single.replacements} 处，首处位于 ${lineInfo}）`,
        ...single.diffLines
      ].join("\n") + diagSuffix;
    }
  };
}
