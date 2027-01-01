/**
 * LinCode - 原生 Git 工作流工具集合 (tool-git)
 *
 * 安全边界：
 * - 全程使用 execFile("git", args, { cwd, windowsHide: true })，禁止 shell: true；
 * - 所有路径参数经 path-guard 校验不越界；
 * - 所有 ref / branch / path 参数拦截前导 '-' 防止 Git 参数注入，路径统一位于 '--' 之后。
 */

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative, resolve } from "node:path";
import type { ToolDefinition } from "../contracts/tool.ts";
import { isInsideRoot, resolveSafeExistingPath, resolveSafeWritePath } from "../core/path-guard.ts";

export interface GitToolsOptions {
  readonly rootDir: string;
  readonly maxOutputChars?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_MAX_OUTPUT_CHARS = 32_000;
const DEFAULT_TIMEOUT_MS = 20_000;

function assertSafeRef(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\0\r\n]/.test(trimmed)) {
    throw new Error(`参数校验失败: 非法 ${label} '${value}'`);
  }
  return trimmed;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... (已截断，原长 ${text.length} 字符，上限 ${maxChars} 字符)`;
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      "git",
      [...args],
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        signal
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr?.trim() || stdout?.trim() || err.message;
          rejectPromise(new Error(`git ${args[0] ?? ""} 执行失败: ${detail}`));
          return;
        }
        resolvePromise({ stdout, stderr });
      }
    );
    child.stdin?.end();
  });
}

async function normalizeRepoRelPaths(rootDir: string, rawPaths: readonly string[], mustExist: boolean): Promise<string[]> {
  const realRoot = await realpath(resolve(rootDir));
  const out: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("-")) {
      throw new Error(`参数校验失败: 非法路径 '${raw}'`);
    }
    const abs = mustExist
      ? await resolveSafeExistingPath(realRoot, trimmed)
      : await resolveSafeWritePath(realRoot, trimmed);
    if (!isInsideRoot(realRoot, abs)) {
      throw new Error(`权限拒绝: 路径 '${raw}' 超出工作区根目录`);
    }
    const rel = relative(realRoot, abs).replace(/\\/g, "/") || ".";
    out.push(rel);
  }
  return out;
}

export function createGitStatusTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_status",
    description: "查看当前 Git 仓库分支、上游同步状态以及暂存/未暂存/未跟踪文件列表（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "Git 仓库状态",
      presentation: { visibility: "secondary", category: "search", label: "Git 状态" }
    },
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_args, signal) {
      const { stdout } = await runGit(options.rootDir, ["status", "--porcelain=v2", "--branch"], timeoutMs, signal);
      if (!stdout.trim()) return "工作区干净，无变更。";
      let branch = "(detached)";
      let upstream = "";
      let ab = "";
      const staged: string[] = [];
      const unstaged: string[] = [];
      const untracked: string[] = [];
      const conflicted: string[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith("# branch.head ")) branch = line.slice(14);
        else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18);
        else if (line.startsWith("# branch.ab ")) ab = line.slice(12);
        else if (line.startsWith("? ")) untracked.push(line.slice(2));
        else if (line.startsWith("u ")) conflicted.push(line.split(" ").slice(10).join(" "));
        else if (line.startsWith("1 ") || line.startsWith("2 ")) {
          const parts = line.split(" ");
          const xy = parts[1] ?? "..";
          const path = line.startsWith("2 ") ? parts.slice(9).join(" ").split("\t")[0] ?? "" : parts.slice(8).join(" ");
          if (xy[0] && xy[0] !== ".") staged.push(`${xy[0]} ${path}`);
          if (xy[1] && xy[1] !== ".") unstaged.push(`${xy[1]} ${path}`);
        }
      }
      const sections = [`分支: ${branch}${upstream ? ` (跟踪 ${upstream}${ab ? ` ${ab}` : ""})` : ""}`];
      if (conflicted.length > 0) sections.push(`冲突 (${conflicted.length}):\n  ${conflicted.join("\n  ")}`);
      if (staged.length > 0) sections.push(`已暂存 (${staged.length}):\n  ${staged.join("\n  ")}`);
      if (unstaged.length > 0) sections.push(`未暂存 (${unstaged.length}):\n  ${unstaged.join("\n  ")}`);
      if (untracked.length > 0) sections.push(`未跟踪 (${untracked.length}):\n  ${untracked.join("\n  ")}`);
      if (conflicted.length === 0 && staged.length === 0 && unstaged.length === 0 && untracked.length === 0) {
        sections.push("工作区干净，无待提交变更。");
      }
      return sections.join("\n\n");
    }
  };
}

export function createGitDiffTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  return {
    name: "git_diff",
    description: "查看 Git 差异（只读，支持 staged、base/target 分支或提交对比、路径过滤与 statOnly 概览）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "Git 差异对比",
      presentation: { visibility: "secondary", category: "search", label: "Git Diff", targetKeys: ["base", "target"] }
    },
    parameters: {
      type: "object",
      properties: {
        staged: { type: "boolean", description: "是否仅查看已暂存变更，默认 false" },
        base: { type: "string", description: "可选，对比基准引用（如 HEAD~1 或 main）" },
        target: { type: "string", description: "可选，对比目标引用" },
        paths: { type: "array", items: { type: "string" }, description: "可选，仅查看指定路径" },
        statOnly: { type: "boolean", description: "是否仅输出统计摘要，默认 false" },
        contextLines: { type: "number", description: "上下文行数（0-10，默认 3）" }
      },
      additionalProperties: false
    },
    async execute(args, signal) {
      const gitArgs = ["diff"];
      if (args["staged"] === true) gitArgs.push("--cached");
      if (args["statOnly"] === true) gitArgs.push("--stat");
      if (typeof args["contextLines"] === "number" && Number.isInteger(args["contextLines"])) {
        gitArgs.push(`-U${Math.max(0, Math.min(10, args["contextLines"]))}`);
      }
      if (typeof args["base"] === "string" && args["base"].trim()) {
        const base = assertSafeRef(args["base"], "base");
        if (typeof args["target"] === "string" && args["target"].trim()) {
          gitArgs.push(base, assertSafeRef(args["target"], "target"));
        } else {
          gitArgs.push(base);
        }
      }
      if (Array.isArray(args["paths"]) && args["paths"].length > 0) {
        const relPaths = await normalizeRepoRelPaths(options.rootDir, args["paths"].map(String), false);
        gitArgs.push("--", ...relPaths);
      }
      const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
      return stdout.trim() ? truncateText(stdout, maxChars) : "(无差异内容)";
    }
  };
}

export function createGitLogTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_log",
    description: "查询 Git 提交历史（只读，支持 limit、path、author、grep 与 since 过滤）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "Git 提交历史",
      presentation: { visibility: "secondary", category: "search", label: "Git Log", targetKeys: ["path", "grep"] }
    },
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "返回条数（1-50，默认 15）" },
        path: { type: "string", description: "可选，按文件路径过滤" },
        author: { type: "string", description: "可选，按作者过滤" },
        grep: { type: "string", description: "可选，按提交信息关键词过滤" },
        since: { type: "string", description: "可选，起始时间（如 '2 weeks ago' 或 '2026-01-01'）" },
        oneline: { type: "boolean", description: "是否单行紧凑输出，默认 true" }
      },
      additionalProperties: false
    },
    async execute(args, signal) {
      const limit = typeof args["limit"] === "number" && Number.isInteger(args["limit"])
        ? Math.max(1, Math.min(50, args["limit"]))
        : 15;
      const oneline = args["oneline"] !== false;
      const gitArgs = ["log", `-n`, String(limit), oneline ? "--pretty=format:%h %ad %an — %s" : "--stat", "--date=short"];
      if (typeof args["author"] === "string" && args["author"].trim()) {
        gitArgs.push(`--author=${args["author"].trim()}`);
      }
      if (typeof args["grep"] === "string" && args["grep"].trim()) {
        gitArgs.push(`--grep=${args["grep"].trim()}`);
      }
      if (typeof args["since"] === "string" && args["since"].trim()) {
        gitArgs.push(`--since=${args["since"].trim()}`);
      }
      if (typeof args["path"] === "string" && args["path"].trim()) {
        const [rel] = await normalizeRepoRelPaths(options.rootDir, [args["path"]], false);
        if (rel) gitArgs.push("--", rel);
      }
      const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
      return stdout.trim() || "(无匹配提交记录)";
    }
  };
}

export function createGitBlameTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_blame",
    description: "查看指定文件行范围的 Git 提交归属（只读，最多 100 行）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "Git 行级归属",
      presentation: { visibility: "secondary", category: "search", label: "Git Blame", targetKeys: ["path"] }
    },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区相对文件路径" },
        startLine: { type: "number", description: "起始行号（1-based，默认 1）" },
        endLine: { type: "number", description: "结束行号（1-based，默认 startLine + 99）" }
      },
      required: ["path"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const rawPath = typeof args["path"] === "string" ? args["path"].trim() : "";
      if (!rawPath) throw new Error("参数校验失败: path 必须是非空字符串");
      const [rel] = await normalizeRepoRelPaths(options.rootDir, [rawPath], true);
      const start = typeof args["startLine"] === "number" && Number.isInteger(args["startLine"]) && args["startLine"] > 0
        ? args["startLine"] : 1;
      const requestedEnd = typeof args["endLine"] === "number" && Number.isInteger(args["endLine"]) && args["endLine"] >= start
        ? args["endLine"] : start + 99;
      const end = Math.min(requestedEnd, start + 99);
      const { stdout } = await runGit(options.rootDir, ["blame", `-L`, `${start},${end}`, "--", rel!], timeoutMs, signal);
      return stdout.trim() || "(无 blame 结果)";
    }
  };
}

export function createGitBranchTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_branch",
    description: "列出 Git 本地或全部分支及当前 HEAD 指向（只读）。",
    metadata: {
      readOnly: true,
      category: "tool",
      shortDescription: "Git 分支列表",
      presentation: { visibility: "secondary", category: "search", label: "Git 分支" }
    },
    parameters: {
      type: "object",
      properties: {
        all: { type: "boolean", description: "是否包含远程跟踪分支，默认 false" }
      },
      additionalProperties: false
    },
    async execute(args, signal) {
      const gitArgs = ["branch", "-vv"];
      if (args["all"] === true) gitArgs.push("-a");
      const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
      return stdout.trim() || "(无分支信息)";
    }
  };
}

export function createGitCommitTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_commit",
    description: "在 Build 模式下提交 Git 变更（可选指定 paths 自动暂存，禁止跳过校验钩子）。",
    metadata: {
      readOnly: false,
      category: "tool",
      shortDescription: "Git 提交变更",
      presentation: { visibility: "primary", category: "edit", label: "Git 提交", targetKeys: ["message"] }
    },
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "提交信息" },
        paths: { type: "array", items: { type: "string" }, description: "可选，提交前暂存的指定文件路径" }
      },
      required: ["message"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const message = typeof args["message"] === "string" ? args["message"].trim() : "";
      if (!message) throw new Error("参数校验失败: message 必须是非空字符串");
      if (Array.isArray(args["paths"]) && args["paths"].length > 0) {
        const relPaths = await normalizeRepoRelPaths(options.rootDir, args["paths"].map(String), false);
        await runGit(options.rootDir, ["add", "--", ...relPaths], timeoutMs, signal);
      }
      const { stdout } = await runGit(options.rootDir, ["commit", "-m", message], timeoutMs, signal);
      return stdout.trim() || "提交完成。";
    }
  };
}

export function createGitStashTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_stash",
    description: "管理 Git 暂存栈（list / push / pop / apply）。",
    metadata: {
      readOnly: false,
      category: "tool",
      shortDescription: "Git 暂存管理",
      presentation: { visibility: "primary", category: "edit", label: "Git Stash", targetKeys: ["action", "message"] }
    },
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "push", "pop", "apply"], description: "暂存操作" },
        message: { type: "string", description: "push 时的说明信息" },
        ref: { type: "string", description: "pop / apply 时的 stash 引用（如 stash@{0}）" },
        includeUntracked: { type: "boolean", description: "push 时是否包含未跟踪文件" }
      },
      required: ["action"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const action = args["action"];
      if (action === "list") {
        const { stdout } = await runGit(options.rootDir, ["stash", "list"], timeoutMs, signal);
        return stdout.trim() || "(暂存栈为空)";
      }
      if (action === "push") {
        const gitArgs = ["stash", "push"];
        if (args["includeUntracked"] === true) gitArgs.push("-u");
        if (typeof args["message"] === "string" && args["message"].trim()) {
          gitArgs.push("-m", args["message"].trim());
        }
        const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
        return stdout.trim() || "已暂存当前工作区修改。";
      }
      if (action === "pop" || action === "apply") {
        const gitArgs = ["stash", action];
        if (typeof args["ref"] === "string" && args["ref"].trim()) {
          gitArgs.push(assertSafeRef(args["ref"], "ref"));
        }
        const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
        return stdout.trim() || `已执行 git stash ${action}。`;
      }
      throw new Error("参数校验失败: action 仅支持 list | push | pop | apply");
    }
  };
}

export function createGitWorktreeTool(options: GitToolsOptions): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    name: "git_worktree",
    description: "管理 Git 工作树（list / add / remove），用于隔离并行开发分支；路径限制在工作区根目录内。",
    metadata: {
      readOnly: false,
      category: "tool",
      shortDescription: "Git 工作树隔离",
      presentation: { visibility: "primary", category: "edit", label: "Git Worktree", targetKeys: ["action", "path", "branch"] }
    },
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove"], description: "工作树操作" },
        path: { type: "string", description: "add / remove 时的相对目录路径" },
        branch: { type: "string", description: "add 时的目标分支名" },
        createBranch: { type: "boolean", description: "add 时是否创建新分支 (-b)" }
      },
      required: ["action"],
      additionalProperties: false
    },
    async execute(args, signal) {
      const action = args["action"];
      if (action === "list") {
        const { stdout } = await runGit(options.rootDir, ["worktree", "list"], timeoutMs, signal);
        return stdout.trim() || "(无工作树记录)";
      }
      const rawPath = typeof args["path"] === "string" ? args["path"].trim() : "";
      if (!rawPath) throw new Error(`参数校验失败: worktree ${String(action)} 需要提供 path`);
      const [relPath] = await normalizeRepoRelPaths(options.rootDir, [rawPath], false);
      if (action === "add") {
        const gitArgs = ["worktree", "add"];
        if (typeof args["branch"] === "string" && args["branch"].trim()) {
          const branch = assertSafeRef(args["branch"], "branch");
          if (args["createBranch"] === true) {
            gitArgs.push("-b", branch, relPath!);
          } else {
            gitArgs.push(relPath!, branch);
          }
        } else {
          gitArgs.push(relPath!);
        }
        const { stdout } = await runGit(options.rootDir, gitArgs, timeoutMs, signal);
        return stdout.trim() || `已创建工作树 ${relPath!}。`;
      }
      if (action === "remove") {
        const { stdout } = await runGit(options.rootDir, ["worktree", "remove", relPath!], timeoutMs, signal);
        return stdout.trim() || `已移除工作树 ${relPath!}。`;
      }
      throw new Error("参数校验失败: action 仅支持 list | add | remove");
    }
  };
}
