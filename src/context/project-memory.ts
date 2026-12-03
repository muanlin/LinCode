/**
 * LinCode - P26 工作区项目记忆 (`LINCODE.md` / `AGENTS.md` / `.lincode/rules/*.md`)
 * 与 `@path/to/file` 瞬态上下文引用解析
 *
 * 复用 `src/tools/path-guard.ts` 路径守卫，严格拦截越界、符号链接逃逸、UNC 与敏感文件。
 */

import { open, readdir, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  isInsideRoot,
  isSensitivePath,
  resolveSafeExistingPath
} from "../tools/path-guard.ts";

const DEFAULT_MAX_INSTRUCTIONS_CHARS = 6_000;
const DEFAULT_MAX_MENTIONS = 8;
const DEFAULT_MAX_FILE_CHARS = 6_000;
const DEFAULT_MAX_TOTAL_MENTION_CHARS = 16_000;
const MAX_READ_BYTES = 256 * 1024;

const INSTRUCTION_CANDIDATES = [
  "LINCODE.md",
  ".lincode/LINCODE.md",
  "AGENTS.md"
] as const;

async function readBoundedTextFile(
  absPath: string,
  maxChars: number
): Promise<{ text: string; truncated: boolean; binary?: boolean } | undefined> {
  const info = await stat(absPath);
  if (!info.isFile()) {
    return undefined;
  }

  const readLen = Math.min(info.size, MAX_READ_BYTES);
  const fh = await open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const { bytesRead } = await fh.read(buf, offset, readLen - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      return { text: "", truncated: false, binary: true };
    }
    const decoded = slice.toString("utf8");
    const clippedByBytes = info.size > MAX_READ_BYTES;
    if (decoded.length > maxChars) {
      return { text: decoded.slice(0, maxChars), truncated: true };
    }
    return { text: decoded, truncated: clippedByBytes };
  } finally {
    await fh.close();
  }
}

async function listRuleFiles(rootDir: string): Promise<string[]> {
  try {
    const safeRulesDir = await resolveSafeExistingPath(rootDir, ".lincode/rules");
    const entries = await readdir(safeRulesDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".md"))
      .map((e) => join(".lincode/rules", e.name).replace(/\\/g, "/"))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

/**
 * 加载工作区指令记忆（`LINCODE.md` -> `.lincode/LINCODE.md` -> `AGENTS.md` -> `.lincode/rules/*.md`）
 */
export async function loadWorkspaceInstructions(
  rootDir: string,
  maxTotalChars = DEFAULT_MAX_INSTRUCTIONS_CHARS
): Promise<string | undefined> {
  const ruleFiles = await listRuleFiles(rootDir);
  const candidates = [...INSTRUCTION_CANDIDATES, ...ruleFiles];
  const sections: string[] = [];
  let remaining = Math.max(200, maxTotalChars);

  for (const relPath of candidates) {
    if (remaining <= 0) {
      break;
    }
    let safePath: string;
    try {
      safePath = await resolveSafeExistingPath(rootDir, relPath);
    } catch {
      continue;
    }
    try {
      const loaded = await readBoundedTextFile(safePath, remaining);
      if (!loaded || loaded.binary) {
        continue;
      }
      const trimmed = loaded.text.trim();
      if (trimmed === "") {
        continue;
      }
      const suffix = loaded.truncated ? "\n... [已截断至项目规范预算上限]" : "";
      sections.push(`--- ${relPath} ---\n${trimmed}${suffix}`);
      remaining -= trimmed.length;
    } catch {
      continue;
    }
  }

  if (sections.length === 0) {
    return undefined;
  }

  return `[工作区项目规范与记忆]\n${sections.join("\n\n")}`;
}

export interface AtMentionMatch {
  query: string;
  start: number;
  end: number;
}

/**
 * 匹配光标前正在输入的 `@path` 片段（用于 TUI / Web 自动补全；自动排除邮箱地址等）
 */
export function findAtMentionBeforeCursor(text: string, cursorPos: number): AtMentionMatch | undefined {
  const safeCursor = Math.max(0, Math.min(text.length, cursorPos));
  const before = text.slice(0, safeCursor);
  const m = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]*)$/.exec(before);
  if (!m) {
    return undefined;
  }
  const query = m[1] ?? "";
  const atIdx = before.length - query.length - 1;
  return { query, start: atIdx, end: safeCursor };
}

/**
 * 从用户输入中提取相对路径式的 `@path` 引用（自动排除邮箱地址等）
 */
export function extractAtFileMentions(input: string, maxMentions = DEFAULT_MAX_MENTIONS): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const pattern = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]+)/g;

  for (const match of input.matchAll(pattern)) {
    const raw = match[1]?.replace(/[.)\]"':]+$/, (m) => (m.includes(")") ? "" : m.replace(/^\.+/, ""))) ?? "";
    const cleaned = raw.replace(/\.+$/, "");
    if (!cleaned) {
      continue;
    }
    const looksLikeFileRef = cleaned.includes("/") || cleaned.includes("\\") || cleaned.includes(".");
    if (!looksLikeFileRef || seen.has(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    result.push(cleaned);
    if (result.length >= maxMentions) {
      break;
    }
  }

  return result;
}

/**
 * 解析并安全读取用户输入中引用的 `@file` 文本片段（仅本轮瞬态注入，不写入永久历史）
 */
export async function buildAtFileContextHint(
  rootDir: string,
  userInput: string,
  options?: {
    maxFileChars?: number | undefined;
    maxTotalChars?: number | undefined;
    maxMentions?: number | undefined;
  }
): Promise<string | undefined> {
  const mentions = extractAtFileMentions(userInput, options?.maxMentions ?? DEFAULT_MAX_MENTIONS);
  if (mentions.length === 0) {
    return undefined;
  }

  const maxFileChars = options?.maxFileChars ?? DEFAULT_MAX_FILE_CHARS;
  let remainingTotal = options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_MENTION_CHARS;
  const parts: string[] = [];

  for (const relPath of mentions) {
    if (remainingTotal <= 0) {
      break;
    }
    let safePath: string;
    try {
      safePath = await resolveSafeExistingPath(rootDir, relPath);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("权限拒绝:") || msg.startsWith("路径非法:")) {
        parts.push(`--- @${relPath} ---\n[${msg}]`);
      }
      continue;
    }

    try {
      const cap = Math.min(maxFileChars, remainingTotal);
      const loaded = await readBoundedTextFile(safePath, cap);
      if (!loaded) {
        continue;
      }
      if (loaded.binary) {
        parts.push(`--- @${relPath} ---\n[已跳过二进制文件]`);
        continue;
      }
      const suffix = loaded.truncated ? "\n... [文件内容已截断]" : "";
      parts.push(`--- @${relPath} ---\n${loaded.text}${suffix}`);
      remainingTotal -= loaded.text.length;
    } catch {
      continue;
    }
  }

  if (parts.length === 0) {
    return undefined;
  }

  return `[用户 @文件引用上下文]\n${parts.join("\n\n")}`;
}

const SKIP_INDEX_DIRS = new Set([".git", ".ssh", "node_modules", "dist"]);

/**
 * 安全列举工作区相对文件路径（供 Web `@file` 自动补全使用）：
 * 严格跳过 `.git`、`node_modules`、敏感文件（`.env*` 等）与工作区外符号链接。
 */
export async function listSafeWorkspaceFiles(
  rootDir: string,
  query = "",
  limit = 20
): Promise<string[]> {
  const realRoot = await realpath(rootDir);
  const maxResults = Math.max(1, Math.min(50, Math.floor(limit)));
  const normQuery = query.trim().toLowerCase().replace(/\\/g, "/");
  const collected: string[] = [];
  const queue: Array<{ absDir: string; depth: number }> = [{ absDir: realRoot, depth: 0 }];
  let scannedDirs = 0;

  while (queue.length > 0 && scannedDirs < 200 && collected.length < 400) {
    const current = queue.shift()!;
    scannedDirs += 1;
    let entries;
    try {
      entries = await readdir(current.absDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const childAbs = join(current.absDir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_INDEX_DIRS.has(entry.name) || current.depth >= 5) {
          continue;
        }
        try {
          const realChild = await realpath(childAbs);
          if (isInsideRoot(realRoot, realChild) && !isSensitivePath(realRoot, realChild)) {
            queue.push({ absDir: realChild, depth: current.depth + 1 });
          }
        } catch {
          continue;
        }
        continue;
      }

      if (!entry.isFile() && !entry.isSymbolicLink()) {
        continue;
      }
      try {
        const realFile = await realpath(childAbs);
        if (!isInsideRoot(realRoot, realFile) || isSensitivePath(realRoot, realFile)) {
          continue;
        }
        const st = await stat(realFile);
        if (!st.isFile()) {
          continue;
        }
        const rel = relative(realRoot, childAbs).replace(/\\/g, "/");
        if (!normQuery || rel.toLowerCase().includes(normQuery)) {
          collected.push(rel);
        }
      } catch {
        continue;
      }
    }
  }

  collected.sort((a, b) => {
    if (normQuery) {
      const aStarts = a.toLowerCase().startsWith(normQuery) ? 0 : 1;
      const bStarts = b.toLowerCase().startsWith(normQuery) ? 0 : 1;
      if (aStarts !== bStarts) {
        return aStarts - bStarts;
      }
    }
    return a.localeCompare(b);
  });

  return collected.slice(0, maxResults);
}
