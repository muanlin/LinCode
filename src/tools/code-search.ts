/**
 * LinCode - P11-2 代码检索工具 (glob / grep)
 *
 * 只读检索工作区内的文件名与文本内容：
 * - 统一受 path-guard 安全边界保护（禁止越界、符号链接逃逸与读取 .env / .git）
 * - 默认跳过 .git、node_modules 与常见构建产物目录，并解析工作区根 .gitignore
 * - 自动忽略二进制文件与超大文件，支持 AbortSignal 取消
 */

import { spawn } from "node:child_process";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { ToolDefinition } from "../contracts/tool.ts";
import { isInsideRoot, isSensitivePath, resolveSafeExistingPath } from "../core/path-guard.ts";
import { matchGlob } from "../core/glob-match.ts";

export interface CodeSearchOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  backend?: "auto" | "rg" | "js" | undefined;
  maxGlobResults?: number | undefined;
  maxGrepResults?: number | undefined;
  maxFileBytes?: number | undefined;
}

const MAX_RG_STDOUT_BYTES = 4 * 1024 * 1024;
let cachedRgAvailable: Promise<boolean> | undefined;

export function detectRipgrepAvailable(): Promise<boolean> {
  if (!cachedRgAvailable) {
    cachedRgAvailable = new Promise<boolean>((resolveProbe) => {
      let settled = false;
      const done = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveProbe(ok);
      };
      const timer = setTimeout(() => done(false), 2_000);
      timer.unref?.();
      try {
        const proc = spawn("rg", ["--version"], { stdio: "ignore", windowsHide: true });
        proc.once("error", () => done(false));
        proc.once("close", (code) => done(code === 0));
      } catch {
        done(false);
      }
    });
  }
  return cachedRgAvailable;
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

type GrepOutputMode = "content" | "files_with_matches" | "count";

function parseRgOutputLine(
  rawLine: string,
  realRoot: string,
  outputMode: GrepOutputMode
): { ok: true; line: string } | { ok: false } {
  if (rawLine === "--") {
    return { ok: true, line: "--" };
  }
  let filePart = "";
  let rest = "";
  if (outputMode === "files_with_matches") {
    filePart = rawLine;
  } else if (outputMode === "count") {
    const colonIdx = rawLine.lastIndexOf(":");
    if (colonIdx <= 0) return { ok: false };
    filePart = rawLine.slice(0, colonIdx);
    rest = rawLine.slice(colonIdx);
  } else {
    const m = /^(.+?)([:-]\d+[:-])([\s\S]*)$/.exec(rawLine);
    if (!m) return { ok: false };
    filePart = m[1]!;
    const sepAndLine = m[2]!;
    const body = m[3]!;
    const trimmed = body.length > 200 ? `${body.slice(0, 197)}...` : body;
    rest = `${sepAndLine} ${trimmed}`;
  }
  const abs = isAbsolute(filePart) ? resolve(filePart) : resolve(realRoot, filePart);
  if (!isInsideRoot(realRoot, abs) || isSensitivePath(realRoot, abs)) {
    return { ok: false };
  }
  const relPosix = relative(realRoot, abs).replace(/\\/g, "/");
  return { ok: true, line: `${relPosix}${rest}` };
}

function applyOffsetAndLimit(
  lines: readonly string[],
  offset: number,
  limit: number,
  label: string
): string {
  const sliced = lines.slice(offset, offset + limit);
  if (sliced.length === 0) {
    return `(未找到匹配项)`;
  }
  const hasMore = lines.length > offset + limit;
  if (hasMore) {
    return [
      ...sliced,
      `... (已截断，仅展示第 ${offset + 1}-${offset + sliced.length} 项，共 ${lines.length} ${label})`
    ].join("\n");
  }
  return sliced.join("\n");
}

async function runRipgrepSearch(params: {
  realRoot: string;
  targetPath: string;
  pattern: string;
  globFilter?: string | undefined;
  caseSensitive: boolean;
  literal: boolean;
  contextLines: number;
  outputMode: GrepOutputMode;
  maxFileBytes: number;
  ignoredDirs: ReadonlySet<string>;
  ignoreRules: readonly GitignoreRule[];
  offset: number;
  limit: number;
  signal?: AbortSignal | undefined;
}): Promise<string | undefined> {
  const rgArgs: string[] = [
    "--no-follow",
    "--no-require-git",
    "--color=never",
    "--no-heading",
    "--with-filename",
    "--max-filesize",
    String(params.maxFileBytes)
  ];
  if (params.outputMode === "files_with_matches") {
    rgArgs.push("--files-with-matches");
  } else if (params.outputMode === "count") {
    rgArgs.push("--count");
  } else {
    rgArgs.push("--line-number");
    if (params.contextLines > 0) {
      rgArgs.push("-C", String(params.contextLines));
    }
  }
  for (const dir of params.ignoredDirs) {
    rgArgs.push("--glob", `!${dir}`, "--glob", `!${dir}/**`);
  }
  rgArgs.push(
    "--glob",
    "!.env",
    "--glob",
    "!.env.*",
    "--glob",
    "!**/*.pem",
    "--glob",
    "!**/*.key"
  );
  if (params.globFilter) {
    rgArgs.push("--glob", params.globFilter.trim());
  }
  if (!params.caseSensitive) {
    rgArgs.push("-i");
  }
  if (params.literal) {
    rgArgs.push("-F");
  }
  rgArgs.push("--", params.pattern, params.targetPath);

  return await new Promise<string | undefined>((resolveRun) => {
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      params.signal?.removeEventListener("abort", onAbort);
      resolveRun(value);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn("rg", rgArgs, {
        cwd: params.realRoot,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true
      });
    } catch {
      finish(undefined);
      return;
    }
    const onAbort = (): void => {
      proc.kill();
      finish("(检索已取消)");
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (totalBytes >= MAX_RG_STDOUT_BYTES) return;
      totalBytes += chunk.length;
      chunks.push(chunk);
    });
    proc.once("error", () => finish(undefined));
    proc.once("close", (code) => {
      if (params.signal?.aborted) {
        finish("(检索已取消)");
        return;
      }
      if (code === 1) {
        finish(`(未找到匹配 '${params.pattern}' 的内容)`);
        return;
      }
      if (code !== 0) {
        finish(undefined);
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf-8");
      const safeLines: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        const parsed = parseRgOutputLine(line, params.realRoot, params.outputMode);
        if (!parsed.ok) continue;
        if (parsed.line !== "--") {
          const fileRel =
            params.outputMode === "files_with_matches"
              ? parsed.line
              : params.outputMode === "count"
                ? parsed.line.slice(0, parsed.line.lastIndexOf(":"))
                : /^(.+?)[:-]\d+[:-]/.exec(parsed.line)?.[1] ?? "";
          if (fileRel && isIgnoredByGitignore(params.ignoreRules, fileRel, false)) {
            continue;
          }
        }
        safeLines.push(parsed.line);
      }
      if (safeLines.length === 0) {
        finish(`(未找到匹配 '${params.pattern}' 的内容)`);
        return;
      }
      const label =
        params.outputMode === "files_with_matches"
          ? "个文件"
          : params.outputMode === "count"
            ? "个文件"
            : "条";
      finish(applyOffsetAndLimit(safeLines, params.offset, params.limit, label));
    });
  });
}

export function createGrepTool(options: CodeSearchOptions): ToolDefinition {
  const defaultMax = options.maxGrepResults ?? DEFAULT_MAX_GREP_RESULTS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const ignoredDirs = buildIgnoredDirs(options.workspaceStateDir);
  const backend = options.backend ?? "auto";

  return {
    name: "grep",
    description:
      "在工作目录文件内容中搜索正则或关键词（只读），优先调用 ripgrep，支持 outputMode (content/files_with_matches/count)、headLimit、offset 与 contextLines。",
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
        outputMode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
          description: "可选，输出模式：content（默认，返回匹配行）、files_with_matches（仅文件路径）、count（每文件匹配次数）"
        },
        headLimit: {
          type: "number",
          description: "可选，返回条目上限（1-500，覆盖 maxResults）"
        },
        offset: {
          type: "number",
          description: "可选，跳过前 N 条结果（默认 0）"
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
          key !== "outputMode" &&
          key !== "headLimit" &&
          key !== "offset" &&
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
      const outputMode = (args["outputMode"] ?? "content") as GrepOutputMode;
      const headLimit = args["headLimit"];
      const offset = args["offset"] ?? 0;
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
        outputMode !== "content" &&
        outputMode !== "files_with_matches" &&
        outputMode !== "count"
      ) {
        throw new Error("参数校验失败: outputMode 仅支持 'content' | 'files_with_matches' | 'count'");
      }
      if (
        headLimit !== undefined &&
        (typeof headLimit !== "number" || !Number.isInteger(headLimit) || headLimit < 1 || headLimit > 500)
      ) {
        throw new Error("参数校验失败: headLimit 必须是 1 到 500 之间的整数");
      }
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) {
        throw new Error("参数校验失败: offset 必须是非负整数");
      }
      if (
        typeof maxReq !== "number" ||
        !Number.isInteger(maxReq) ||
        maxReq < 1 ||
        maxReq > 200
      ) {
        throw new Error("参数校验失败: maxResults 必须是 1 到 200 之间的整数");
      }
      const effectiveLimit = typeof headLimit === "number" ? headLimit : maxReq;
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
      const useRg =
        backend === "rg" || (backend === "auto" && (await detectRipgrepAvailable()));
      if (useRg) {
        const rgResult = await runRipgrepSearch({
          realRoot,
          targetPath,
          pattern,
          globFilter: typeof globFilter === "string" ? globFilter : undefined,
          caseSensitive,
          literal,
          contextLines,
          outputMode,
          maxFileBytes,
          ignoredDirs,
          ignoreRules,
          offset,
          limit: effectiveLimit,
          signal
        });
        if (rgResult !== undefined) {
          return rgResult;
        }
      }

      const files = info.isFile()
        ? [{ absPath: targetPath, relPosix: relative(realRoot, targetPath).replace(/\\/g, "/"), mtimeMs: info.mtimeMs }]
        : await collectWorkspaceFiles(realRoot, targetPath, { signal, ignoreRules, ignoredDirs });

      const matches: string[] = [];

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

        if (outputMode === "files_with_matches") {
          matches.push(f.relPosix);
          continue;
        }
        if (outputMode === "count") {
          matches.push(`${f.relPosix}:${matchedIndices.length}`);
          continue;
        }

        if (contextLines === 0) {
          for (const idx of matchedIndices) {
            const line = lines[idx]!;
            const trimmed = line.length > 200 ? `${line.slice(0, 197)}...` : line;
            matches.push(`${f.relPosix}:${idx + 1}: ${trimmed}`);
          }
          continue;
        }

        // 合并重叠的上下文窗口，匹配行用 `:` 分隔、上下文行用 `-` 分隔
        const matchedSet = new Set(matchedIndices);
        const windows: Array<{ start: number; end: number }> = [];
        for (const idx of matchedIndices) {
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

      const label =
        outputMode === "files_with_matches" || outputMode === "count" ? "个文件" : "条";
      return applyOffsetAndLimit(matches, offset, effectiveLimit, label);
    }
  };
}
