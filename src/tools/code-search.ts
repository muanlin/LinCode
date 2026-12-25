/**
 * LinCode - P11-2 代码检索工具 (glob / grep)
 *
 * 只读检索工作区内的文件名与文本内容：
 * - 统一受 path-guard 安全边界保护（禁止越界、符号链接逃逸与读取 .env / .git）
 * - 默认跳过 .git、node_modules 与常见构建产物目录，并解析工作区根 .gitignore
 * - 自动忽略二进制文件与超大文件，支持 AbortSignal 取消
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import type { ToolDefinition } from "../contracts/tool.ts";
import { isInsideRoot, isSensitivePath, resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import { matchGlob } from "../core/shared/glob-match.ts";

export interface CodeSearchOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  maxGlobResults?: number | undefined;
  maxGrepResults?: number | undefined;
  maxFileBytes?: number | undefined;
}

const DEFAULT_MAX_GLOB_RESULTS = 100;
const DEFAULT_MAX_GREP_RESULTS = 50;
const DEFAULT_MAX_FILE_BYTES = 524_288;
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".lincode",
  ".lineda",
  ".venv",
  "__pycache__",
  "target",
  "build",
  "coverage",
  ".next",
  "out"
]);

interface CollectOptions {
  signal?: AbortSignal | undefined;
  ignoreRules: readonly GitignoreRule[];
  ignoredDirs: ReadonlySet<string>;
}

interface GitignoreRule {
  pattern: string;
  negated: boolean;
  directoryOnly: boolean;
  anchored: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("检索已取消");
  }
}

async function loadGitignoreRules(realRoot: string): Promise<GitignoreRule[]> {
  let raw: string;
  try {
    raw = await readFile(join(realRoot, ".gitignore"), "utf-8");
  } catch {
    return [];
  }
  const rules: GitignoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    const negated = line.startsWith("!");
    let pattern = negated ? line.slice(1) : line;
    if (pattern === "") {
      continue;
    }
    const directoryOnly = pattern.endsWith("/");
    if (directoryOnly) {
      pattern = pattern.slice(0, -1);
    }
    const anchored = pattern.startsWith("/");
    if (anchored) {
      pattern = pattern.slice(1);
    }
    if (pattern === "") {
      continue;
    }
    rules.push({ pattern: pattern.replace(/\\/g, "/"), negated, directoryOnly, anchored });
  }
  return rules;
}

function matchesIgnoreRule(rule: GitignoreRule, relPosix: string): boolean {
  const baseName = relPosix.slice(relPosix.lastIndexOf("/") + 1);
  if (rule.anchored || rule.pattern.includes("/")) {
    if (matchGlob(rule.pattern, relPosix)) {
      return true;
    }
    return rule.pattern.includes("/") && matchGlob(`${rule.pattern}/**`, relPosix);
  }
  return matchGlob(rule.pattern, baseName);
}

function isIgnoredByGitignore(
  rules: readonly GitignoreRule[],
  relPosix: string,
  isDirectory: boolean
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) {
      continue;
    }
    if (matchesIgnoreRule(rule, relPosix)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function buildIgnoredDirs(workspaceStateDir?: string): Set<string> {
  const dirs = new Set(IGNORED_DIRS);
  if (workspaceStateDir && workspaceStateDir.trim() !== "") {
    dirs.add(workspaceStateDir.trim().replace(/[\\/]+$/, ""));
  }
  return dirs;
}

async function collectWorkspaceFiles(
  realRoot: string,
  startDir: string,
  options: CollectOptions,
  visitedDirs = new Set<string>()
): Promise<Array<{ absPath: string; relPosix: string; mtimeMs: number }>> {
  throwIfAborted(options.signal);
  const realStart = await realpath(startDir);
  if (!isInsideRoot(realRoot, realStart) || visitedDirs.has(realStart)) {
    return [];
  }
  visitedDirs.add(realStart);

  const out: Array<{ absPath: string; relPosix: string; mtimeMs: number }> = [];
  const entries = await readdir(realStart, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    throwIfAborted(options.signal);
    if (options.ignoredDirs.has(entry.name)) {
      continue;
    }
    const childPath = join(realStart, entry.name);
    let realChild: string;
    try {
      realChild = await realpath(childPath);
    } catch {
      continue;
    }
    if (!isInsideRoot(realRoot, realChild) || isSensitivePath(realRoot, realChild)) {
      continue;
    }

    let info;
    try {
      info = await stat(realChild);
    } catch {
      continue;
    }

    if (info.isDirectory()) {
      const relPosix = relative(realRoot, realChild).replace(/\\/g, "/");
      if (isIgnoredByGitignore(options.ignoreRules, relPosix, true)) {
        continue;
      }
      const nested = await collectWorkspaceFiles(realRoot, realChild, options, visitedDirs);
      out.push(...nested);
    } else if (info.isFile()) {
      const relPosix = relative(realRoot, realChild).replace(/\\/g, "/");
      if (isIgnoredByGitignore(options.ignoreRules, relPosix, false)) {
        continue;
      }
      out.push({ absPath: realChild, relPosix, mtimeMs: info.mtimeMs });
    }
  }
  return out;
}

function matchesSearchGlob(pattern: string, relPosix: string, baseRel: string): boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  // 若模式中不含 `/`（如 `*.ts`），则匹配任意层级下的文件名
  const effective = normalized.includes("/") ? normalized : `**/${normalized}`;
  const matchTarget =
    baseRel === ""
      ? relPosix
      : relPosix.startsWith(`${baseRel}/`)
        ? relPosix.slice(baseRel.length + 1)
        : relPosix;
  return matchGlob(effective, matchTarget) || matchGlob(effective, relPosix);
}

export function createGlobTool(options: CodeSearchOptions): ToolDefinition {
  const defaultMax = options.maxGlobResults ?? DEFAULT_MAX_GLOB_RESULTS;
  const ignoredDirs = buildIgnoredDirs(options.workspaceStateDir);

  return {
    name: "glob",
    description: "按 glob 模式在工作目录内高速检索文件路径（只读，默认按修改时间倒序，如 '**/*.ts' 或 'src/*.json'）。",
    metadata: { readOnly: true, category: "tool", shortDescription: "按 glob 模式检索文件路径" },
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "glob 匹配模式，如 '**/*.ts'、'*.md'" },
        path: { type: "string", description: "可选，起始相对目录，默认为 '.'" },
        sort: {
          type: "string",
          enum: ["mtime", "path"],
          description: "可选，排序方式：mtime（修改时间倒序，默认）或 path（字典序）"
        },
        maxResults: {
          type: "number",
          description: `可选，最多返回条目数（1-500，默认 ${defaultMax}）`
        }
      },
      required: ["pattern"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "pattern" && key !== "path" && key !== "sort" && key !== "maxResults") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const pattern = args["pattern"];
      const rawPath = args["path"] ?? ".";
      const sortMode = args["sort"] ?? "mtime";
      const maxReq = args["maxResults"] ?? defaultMax;

      if (typeof pattern !== "string" || pattern.trim() === "") {
        throw new Error("参数校验失败: pattern 必须是非空字符串");
      }
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (sortMode !== "mtime" && sortMode !== "path") {
        throw new Error("参数校验失败: sort 仅支持 'mtime' 或 'path'");
      }
      if (
        typeof maxReq !== "number" ||
        !Number.isInteger(maxReq) ||
        maxReq < 1 ||
        maxReq > 500
      ) {
        throw new Error("参数校验失败: maxResults 必须是 1 到 500 之间的整数");
      }
      throwIfAborted(signal);

      const realRoot = await realpath(options.rootDir);
      const targetDir = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetDir);
      if (!info.isDirectory()) {
        throw new Error(`目标路径 '${rawPath}' 不是目录`);
      }

      const ignoreRules = await loadGitignoreRules(realRoot);
      const files = await collectWorkspaceFiles(realRoot, targetDir, { signal, ignoreRules, ignoredDirs });
      const baseRel = relative(realRoot, targetDir).replace(/\\/g, "/");

      const matched: Array<{ relPosix: string; mtimeMs: number }> = [];
      for (const f of files) {
        throwIfAborted(signal);
        if (matchesSearchGlob(pattern.trim(), f.relPosix, baseRel)) {
          matched.push({ relPosix: f.relPosix, mtimeMs: f.mtimeMs });
        }
      }

      if (matched.length === 0) {
        return `(未找到匹配 '${pattern}' 的文件)`;
      }

      if (sortMode === "mtime") {
        matched.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.relPosix.localeCompare(b.relPosix)));
      } else {
        matched.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
      }

      const truncated = matched.length > maxReq;
      const slice = matched.slice(0, maxReq).map((m) => m.relPosix);
      if (truncated) {
        slice.push(`... (已截断，仅展示前 ${maxReq} 项，共匹配 ${matched.length} 项)`);
      }
      return slice.join("\n");
    }
  };
}

export function createGrepTool(options: CodeSearchOptions): ToolDefinition {
  const defaultMax = options.maxGrepResults ?? DEFAULT_MAX_GREP_RESULTS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const ignoredDirs = buildIgnoredDirs(options.workspaceStateDir);

  return {
    name: "grep",
    description:
      "在工作目录文件内容中搜索正则或关键词（只读），返回 `文件:行号: 内容` 匹配行（可选 contextLines 返回上下文行）。",
    metadata: { readOnly: true, category: "tool", shortDescription: "按正则搜索文件内容" },
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "正则表达式或搜索关键词" },
        path: { type: "string", description: "可选，相对文件或目录路径，默认为 '.'" },
        glob: { type: "string", description: "可选，文件名过滤 glob（如 '*.ts'）" },
        caseSensitive: { type: "boolean", description: "是否区分大小写，默认 true" },
        literal: { type: "boolean", description: "是否按纯文本字面量匹配（不解析正则），默认 false" },
        contextLines: {
          type: "number",
          description: "可选，每处匹配前后附带的上下文行数（0-5，默认 0）"
        },
        maxResults: {
          type: "number",
          description: `可选，最多返回匹配行数（1-200，默认 ${defaultMax}）`
        }
      },
      required: ["pattern"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (
          key !== "pattern" &&
          key !== "path" &&
          key !== "glob" &&
          key !== "caseSensitive" &&
          key !== "literal" &&
          key !== "contextLines" &&
          key !== "maxResults"
        ) {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const pattern = args["pattern"];
      const rawPath = args["path"] ?? ".";
      const globFilter = args["glob"];
      const caseSensitive = args["caseSensitive"] ?? true;
      const literal = args["literal"] ?? false;
      const contextLines = args["contextLines"] ?? 0;
      const maxReq = args["maxResults"] ?? defaultMax;

      if (typeof pattern !== "string" || pattern.length === 0) {
        throw new Error("参数校验失败: pattern 必须是非空字符串");
      }
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (globFilter !== undefined && (typeof globFilter !== "string" || globFilter.trim() === "")) {
        throw new Error("参数校验失败: glob 必须是非空字符串");
      }
      if (typeof caseSensitive !== "boolean") {
        throw new Error("参数校验失败: caseSensitive 必须是布尔值");
      }
      if (typeof literal !== "boolean") {
        throw new Error("参数校验失败: literal 必须是布尔值");
      }
      if (
        typeof contextLines !== "number" ||
        !Number.isInteger(contextLines) ||
        contextLines < 0 ||
        contextLines > 5
      ) {
        throw new Error("参数校验失败: contextLines 必须是 0 到 5 之间的整数");
      }
      if (
        typeof maxReq !== "number" ||
        !Number.isInteger(maxReq) ||
        maxReq < 1 ||
        maxReq > 200
      ) {
        throw new Error("参数校验失败: maxResults 必须是 1 到 200 之间的整数");
      }
      throwIfAborted(signal);

      let matcher: RegExp;
      try {
        const source = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : pattern;
        matcher = new RegExp(source, caseSensitive ? "" : "i");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`参数校验失败: 无效正则表达式 '${pattern}' (${msg})`);
      }

      const realRoot = await realpath(options.rootDir);
      const targetPath = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetPath);

      const ignoreRules = await loadGitignoreRules(realRoot);
      const files = info.isFile()
        ? [{ absPath: targetPath, relPosix: relative(realRoot, targetPath).replace(/\\/g, "/"), mtimeMs: info.mtimeMs }]
        : await collectWorkspaceFiles(realRoot, targetPath, { signal, ignoreRules, ignoredDirs });

      const matches: string[] = [];
      let totalMatches = 0;

      for (const f of files) {
        throwIfAborted(signal);
        if (globFilter && !matchesSearchGlob(globFilter.trim(), f.relPosix, "")) {
          continue;
        }
        let fStat;
        try {
          fStat = await stat(f.absPath);
        } catch {
          continue;
        }
        if (fStat.size > maxFileBytes) {
          continue;
        }

        let content: string;
        try {
          content = await readFile(f.absPath, "utf-8");
        } catch {
          continue;
        }
        if (content.includes("\0")) {
          continue;
        }

        const lines = content.split(/\r?\n/);
        const matchedIndices: number[] = [];
        for (let idx = 0; idx < lines.length; idx++) {
          if (matcher.test(lines[idx]!)) {
            matchedIndices.push(idx);
          }
        }
        if (matchedIndices.length === 0) {
          continue;
        }
        totalMatches += matchedIndices.length;

        if (contextLines === 0) {
          for (const idx of matchedIndices) {
            if (matches.length >= maxReq) break;
            const line = lines[idx]!;
            const trimmed = line.length > 200 ? `${line.slice(0, 197)}...` : line;
            matches.push(`${f.relPosix}:${idx + 1}: ${trimmed}`);
          }
          continue;
        }

        // 合并重叠的上下文窗口，匹配行用 `:` 分隔、上下文行用 `-` 分隔
        const matchedSet = new Set(matchedIndices);
        const windows: Array<{ start: number; end: number }> = [];
        let emittedForBudget = 0;
        for (const idx of matchedIndices) {
          if (matches.filter((l) => l !== "--").length + emittedForBudget >= maxReq) break;
          emittedForBudget += 1;
          const start = Math.max(0, idx - contextLines);
          const end = Math.min(lines.length - 1, idx + contextLines);
          const last = windows[windows.length - 1];
          if (last && start <= last.end + 1) {
            last.end = Math.max(last.end, end);
          } else {
            windows.push({ start, end });
          }
        }
        for (const win of windows) {
          if (matches.length > 0 && matches[matches.length - 1] !== "--") {
            matches.push("--");
          }
          for (let lineIdx = win.start; lineIdx <= win.end; lineIdx += 1) {
            const line = lines[lineIdx]!;
            const trimmed = line.length > 200 ? `${line.slice(0, 197)}...` : line;
            const sep = matchedSet.has(lineIdx) ? ":" : "-";
            matches.push(`${f.relPosix}${sep}${lineIdx + 1}${sep} ${trimmed}`);
          }
        }
      }

      if (matches.length === 0) {
        return `(未找到匹配 '${pattern}' 的内容)`;
      }

      if (totalMatches > maxReq) {
        matches.push(`... (已截断，仅展示前 ${maxReq} 条，共匹配 ${totalMatches} 条)`);
      }
      return matches.join("\n");
    }
  };
}
