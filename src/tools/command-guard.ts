/**
 * LinCode - 命令与删除安全守卫 (command-guard)
 *
 * 负责：
 * 1. 检测终端命令中的提权企图（sudo / su / doas / pkexec / runas / Start-Process -Verb RunAs 等）；
 * 2. 解析终端删除命令并前置拦截危险模式（未展开变量、通配符、cd + rm 串联、未命中目标路径、根目录/父目录/敏感路径）；
 * 3. 结合会话新建资产台账 (createdPaths) 与安全中间产物白名单，区分“可安全自动清理的产物”与“需用户明确弹窗授权的既有资产”。
 */

import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { isInsideRoot, isSensitivePath, resolveSafeExistingPath } from "./path-guard.ts";

const PROTECTED_ROOT_SEGMENTS = new Set([
  ".git",
  ".lincode",
  "src",
  "tests",
  "configs",
  "docs",
  "examples",
  "node_modules",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "agents.md",
  "claude.md",
  "readme.md"
]);

const SAFE_ARTIFACT_DIRS = new Set([
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "coverage",
  "tmp",
  "temp",
  "__pycache__",
  ".pytest_cache"
]);

const SAFE_ARTIFACT_EXTENSIONS = [".tmp", ".temp", ".log", ".bak"];

const ESCALATION_BINARIES = new Set(["sudo", "su", "doas", "pkexec", "runas"]);
const CD_BINARIES = new Set(["cd", "pushd", "set-location", "sl", "chdir"]);
const DELETE_BINARIES = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "del",
  "erase",
  "rd",
  "remove-item",
  "ri"
]);

export type DeleteEvaluationResult =
  | {
      status: "hard-deny";
      reason: string;
    }
  | {
      status: "safe-artifact" | "requires-approval";
      resolvedRelPaths: string[];
    };

export type ShellInspectionResult =
  | { kind: "normal" }
  | { kind: "escalation"; reason: string; commandSummary: string }
  | {
      kind: "delete";
      evaluation: DeleteEvaluationResult;
    };

export function normalizeRelPosix(relPath: string): string {
  const replaced = relPath.replace(/\\/g, "/").replace(/\/+/g, "/");
  const stripped = replaced.replace(/^\.\//, "").replace(/\/+$/, "");
  return stripped;
}

function hasCreatedPath(createdPaths: ReadonlySet<string>, normRel: string): boolean {
  if (createdPaths.has(normRel)) {
    return true;
  }
  if (process.platform === "win32") {
    const lower = normRel.toLowerCase();
    for (const item of createdPaths) {
      if (item.toLowerCase() === lower) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 判断规范化相对路径是否属于本会话刚刚新建的文件，或非核心源码目录下的已知构建/临时中间产物。
 */
export function isSessionCreatedOrSafeArtifact(
  relPosix: string,
  createdPaths: ReadonlySet<string>
): boolean {
  const norm = normalizeRelPosix(relPosix);
  if (norm === "" || norm === "." || norm === ".." || norm.startsWith("../") || path.isAbsolute(norm)) {
    return false;
  }

  const lower = norm.toLowerCase();
  const segments = lower.split("/").filter(Boolean);
  if (segments.length === 0) {
    return false;
  }
  if (segments.includes(".git")) {
    return false;
  }
  const base = segments[segments.length - 1]!;
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
    return false;
  }

  // 本会话新建的文件（写入前不存在）即使在 src/ 或 tests/ 下也允许用户在重做时自动删除
  if (hasCreatedPath(createdPaths, norm)) {
    return true;
  }

  const top = segments[0]!;
  if (PROTECTED_ROOT_SEGMENTS.has(top)) {
    return false;
  }

  if (SAFE_ARTIFACT_DIRS.has(top)) {
    return true;
  }

  return SAFE_ARTIFACT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function hasDangerousTokenSyntax(rawTarget: string): string | undefined {
  if (rawTarget.includes("\0")) {
    return "路径包含非法空字节";
  }
  if (/[*?]/.test(rawTarget)) {
    return `删除目标 '${rawTarget}' 包含通配符，可能波及意外文件或父目录`;
  }
  if (/\$\w|\$\{|`|\$\(|%[^%]+%/.test(rawTarget)) {
    return `删除目标 '${rawTarget}' 包含未展开变量或命令替换，存在误删父目录/根目录风险`;
  }
  const trimmed = rawTarget.trim();
  if (
    trimmed === "" ||
    trimmed === "." ||
    trimmed === "./" ||
    trimmed === ".\\" ||
    trimmed === ".." ||
    trimmed === "../" ||
    trimmed === "..\\" ||
    trimmed === "/" ||
    trimmed === "\\"
  ) {
    return `禁止直接对 '${trimmed || "(空路径)"}' 执行删除`;
  }
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return `禁止删除网络 UNC 路径 '${trimmed}'`;
  }
  return undefined;
}

/**
 * 校验并分类一组待删除路径（供 `delete_path` 工具与 `run_command` 共享）。
 */
export async function evaluateDeleteTargets(options: {
  rootDir: string;
  cwd?: string | undefined;
  rawPaths: readonly string[];
  recursive: boolean;
  createdPaths: ReadonlySet<string>;
}): Promise<DeleteEvaluationResult> {
  if (options.rawPaths.length === 0) {
    return {
      status: "hard-deny",
      reason: "拒绝删除: 未指定明确的目标路径，已阻止可能的盲删操作"
    };
  }

  let realRoot: string;
  let baseCwd: string;
  try {
    realRoot = await realpath(options.rootDir);
    baseCwd = options.cwd
      ? await resolveSafeExistingPath(options.rootDir, options.cwd)
      : realRoot;
  } catch (err: unknown) {
    return {
      status: "hard-deny",
      reason: err instanceof Error ? err.message : "工作目录校验失败，已阻止删除"
    };
  }

  const resolvedRelPaths: string[] = [];
  let allSafeArtifacts = true;

  for (const raw of options.rawPaths) {
    const syntaxErr = hasDangerousTokenSyntax(raw);
    if (syntaxErr) {
      return {
        status: "hard-deny",
        reason: `阻止高危删除: ${syntaxErr}`
      };
    }

    const trimmed = raw.trim();
    const candidate = path.resolve(baseCwd, trimmed);
    if (!isInsideRoot(realRoot, candidate)) {
      return {
        status: "hard-deny",
        reason: `权限拒绝: 删除目标 '${trimmed}' 超出工作区根目录`
      };
    }

    const relFromRoot = normalizeRelPosix(path.relative(realRoot, candidate));
    if (relFromRoot === "" || relFromRoot === "." || relFromRoot.startsWith("..")) {
      return {
        status: "hard-deny",
        reason: `禁止删除工作区根目录或父目录 ('${trimmed}')`
      };
    }

    let stats;
    try {
      stats = await lstat(candidate);
    } catch {
      return {
        status: "hard-deny",
        reason: `拒绝删除: 目标 '${trimmed}' 不存在（未命中目标路径，已阻止可能波及父目录的${options.recursive ? "递归" : ""}删除）`
      };
    }

    // 校验符号链接或真实路径未逃逸工作区且非敏感文件 (.git / .env)
    let realTarget = candidate;
    if (!stats.isSymbolicLink()) {
      try {
        realTarget = await realpath(candidate);
      } catch {
        return {
          status: "hard-deny",
          reason: `拒绝删除: 无法解析目标 '${trimmed}' 的真实路径`
        };
      }
      if (!isInsideRoot(realRoot, realTarget) || realTarget === realRoot) {
        return {
          status: "hard-deny",
          reason: `权限拒绝: 删除目标 '${trimmed}' 解析后越界或指向根目录`
        };
      }
    } else {
      try {
        const realParent = await realpath(path.dirname(candidate));
        if (!isInsideRoot(realRoot, realParent)) {
          return {
            status: "hard-deny",
            reason: `权限拒绝: 符号链接父目录越界 '${trimmed}'`
          };
        }
      } catch {
        return {
          status: "hard-deny",
          reason: `拒绝删除: 无法解析 '${trimmed}' 所属目录`
        };
      }
    }

    if (isSensitivePath(realRoot, candidate) || isSensitivePath(realRoot, realTarget)) {
      return {
        status: "hard-deny",
        reason: `权限拒绝: 禁止删除敏感路径 '${trimmed}'`
      };
    }

    resolvedRelPaths.push(relFromRoot);
    if (!isSessionCreatedOrSafeArtifact(relFromRoot, options.createdPaths)) {
      allSafeArtifacts = false;
    }
  }

  return {
    status: allSafeArtifacts ? "safe-artifact" : "requires-approval",
    resolvedRelPaths
  };
}

interface ParsedToken {
  text: string;
  quoted: boolean;
}

interface ParsedSegment {
  tokens: ParsedToken[];
  raw: string;
}

function splitCommandSegments(command: string): ParsedSegment[] {
  const segments: ParsedSegment[] = [];
  let tokens: ParsedToken[] = [];
  let current = "";
  let currentQuoted = false;
  let hasToken = false;
  let quoteChar: "'" | '"' | null = null;
  let segStart = 0;

  const pushToken = () => {
    if (hasToken || current.length > 0) {
      tokens.push({ text: current, quoted: currentQuoted });
    }
    current = "";
    currentQuoted = false;
    hasToken = false;
  };

  const pushSegment = (endIdx: number) => {
    pushToken();
    if (tokens.length > 0) {
      segments.push({
        tokens,
        raw: command.slice(segStart, endIdx).trim()
      });
    }
    tokens = [];
    segStart = endIdx;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quoteChar) {
      if (ch === "\\" && quoteChar === '"' && i + 1 < command.length) {
        current += command[i + 1]!;
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === quoteChar) {
        quoteChar = null;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      currentQuoted = true;
      hasToken = true;
      continue;
    }

    if (ch === "\n" || ch === ";") {
      pushSegment(i);
      segStart = i + 1;
      continue;
    }

    if (ch === "|" || ch === "&") {
      const next = command[i + 1];
      pushSegment(i);
      if (next === ch) {
        i += 1;
      }
      segStart = i + 1;
      continue;
    }

    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }

    current += ch;
    hasToken = true;
  }

  pushSegment(command.length);
  return segments;
}

function detectEscalation(segments: readonly ParsedSegment[], rawCommand: string): string | undefined {
  for (const seg of segments) {
    const head = (seg.tokens[0]?.text ?? "").toLowerCase();
    const baseHead = path.posix.basename(head.replace(/\\/g, "/"));
    if (ESCALATION_BINARIES.has(baseHead)) {
      return `检测到提权指令 '${baseHead}'`;
    }
    if (
      baseHead === "chmod" &&
      seg.tokens.some((t) => /^\+s$|^[ugo]*\+s$|^[467]\d{3}$/.test(t.text))
    ) {
      return "检测到 SUID/SGID 提权操作 (chmod)";
    }
    if (baseHead === "start-process" && /-verb\b/i.test(seg.raw) && /\brunas\b/i.test(seg.raw)) {
      return "检测到 Windows RunAs 提权操作 (Start-Process -Verb RunAs)";
    }
  }
  if (/(^|[;&|]\s*)(sudo|doas|pkexec|runas)\b/i.test(rawCommand)) {
    return "检测到提权前缀指令";
  }
  return undefined;
}

function isFlagToken(binary: string, token: string): boolean {
  if (token.startsWith("-")) {
    return true;
  }
  if ((binary === "del" || binary === "erase" || binary === "rd" || binary === "rmdir") && /^\/[a-z]/i.test(token)) {
    return true;
  }
  return false;
}

function isRecursiveFlag(binary: string, token: string): boolean {
  const lower = token.toLowerCase();
  if (binary === "rm" || binary === "remove-item" || binary === "ri") {
    if (lower === "--recursive" || lower === "-recurse" || lower === "-r") {
      return true;
    }
    if (lower.startsWith("-") && !lower.startsWith("--") && lower.includes("r")) {
      return true;
    }
  }
  if ((binary === "rd" || binary === "rmdir") && (lower === "/s" || lower === "-r")) {
    return true;
  }
  if ((binary === "del" || binary === "erase") && lower === "/s") {
    return true;
  }
  return false;
}

/**
 * 检查终端命令中的提权企图与删除安全风险。
 */
export async function inspectShellCommand(
  command: string,
  options: {
    rootDir: string;
    cwd?: string | undefined;
    createdPaths: ReadonlySet<string>;
  }
): Promise<ShellInspectionResult> {
  const segments = splitCommandSegments(command);

  const escalationReason = detectEscalation(segments, command);
  if (escalationReason) {
    return {
      kind: "escalation",
      reason: `${escalationReason}。尝试提权必须经过用户明确弹窗授权才可继续。`,
      commandSummary: command.trim()
    };
  }

  let sawCdBeforeDelete = false;
  let hasAnyDelete = false;
  const deleteTargets: string[] = [];
  let anyRecursive = false;

  for (const seg of segments) {
    if (seg.tokens.length === 0) {
      continue;
    }
    const rawHead = seg.tokens[0]!.text;
    const head = path.posix.basename(rawHead.replace(/\\/g, "/")).toLowerCase();

    if (CD_BINARIES.has(head)) {
      sawCdBeforeDelete = true;
      continue;
    }

    // PowerShell/Cmd 常见隐晦删除或无法静态预判目标的复合删除
    if (head === "find" && seg.tokens.some((t) => t.text === "-delete")) {
      return {
        kind: "delete",
        evaluation: {
          status: "hard-deny",
          reason: "禁止使用 'find ... -delete' 执行无预检批量删除，请使用专用工具 delete_path 指定明确路径"
        }
      };
    }

    if (head === "xargs" && seg.tokens.some((t) => DELETE_BINARIES.has(t.text.toLowerCase()))) {
      return {
        kind: "delete",
        evaluation: {
          status: "hard-deny",
          reason: "禁止通过管道 'xargs rm/del' 批量删除，请使用专用工具 delete_path 指定明确路径"
        }
      };
    }

    if (head === "git" && seg.tokens[1]?.text.toLowerCase() === "clean") {
      hasAnyDelete = true;
      anyRecursive = seg.tokens.some((t) => t.text.includes("d"));
      const rawPaths = seg.tokens
        .slice(2)
        .filter((t) => !t.text.startsWith("-") && t.text !== "--")
        .map((t) => t.text);
      if (rawPaths.length === 0) {
        return {
          kind: "delete",
          evaluation: {
            status: "requires-approval",
            resolvedRelPaths: ["(git clean 工作区未跟踪文件)"]
          }
        };
      }
      deleteTargets.push(...rawPaths);
      continue;
    }

    if (DELETE_BINARIES.has(head)) {
      hasAnyDelete = true;
      if (sawCdBeforeDelete) {
        return {
          kind: "delete",
          evaluation: {
            status: "hard-deny",
            reason: "阻止高危删除: 禁止将 cd 与删除命令串联执行（cd 失败或相对跳转极易误删父目录），请直接使用 delete_path 工具或传入工作区相对路径"
          }
        };
      }

      // 在整段删除命令中先检查原始引号外变量/命令替换/通配风险
      const restRaw = seg.tokens.slice(1).map((t) => t.text);
      for (let idx = 0; idx < restRaw.length; idx += 1) {
        const tok = restRaw[idx]!;
        if ((head === "remove-item" || head === "ri") && tok.toLowerCase() === "-path") {
          continue;
        }
        if (isRecursiveFlag(head, tok)) {
          anyRecursive = true;
        }
        if (isFlagToken(head, tok)) {
          continue;
        }
        deleteTargets.push(tok);
      }
    }
  }

  if (!hasAnyDelete) {
    return { kind: "normal" };
  }

  // 若命令字符串本身对删除段落含命令替换（`$(...)` / backtick），一律硬拦截
  if (/`|\$\(/.test(command)) {
    return {
      kind: "delete",
      evaluation: {
        status: "hard-deny",
        reason: "阻止高危删除: 禁止在删除命令中使用命令替换 ($(...) / 反引号)"
      }
    };
  }

  const evaluation = await evaluateDeleteTargets({
    rootDir: options.rootDir,
    cwd: options.cwd,
    rawPaths: deleteTargets,
    recursive: anyRecursive,
    createdPaths: options.createdPaths
  });

  return {
    kind: "delete",
    evaluation
  };
}
