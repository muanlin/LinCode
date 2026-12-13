/**
 * LinCode - RAG 代码与文档 BM25 检索核心引擎（零外部依赖）
 *
 * 支持：
 * - 代码标识符拆分（camelCase / snake_case）与中文双字切分（CJK bigrams）
 * - 按行重叠分块（chunking），保留精确行号范围
 * - 自动过滤敏感文件（.env / .git / .ssh / .npmrc）与二进制/大文件
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import type { RagIndexStats, RagSearchHit, RagSearchOptions } from "../contracts/services.ts";
import { isInsideRoot, isSensitivePath } from "../core/shared/path-guard.ts";

export interface RagChunk {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  tokens: string[];
  termFreqs: Map<string, number>;
}

export interface Bm25IndexOptions {
  rootDir: string;
  maxFiles?: number | undefined;
  maxFileBytes?: number | undefined;
  chunkLines?: number | undefined;
  overlapLines?: number | undefined;
  ignoreDirs?: readonly string[] | undefined;
}

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  ".lincode",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo"
]);

const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yaml",
  ".yml",
  ".md",
  ".txt",
  ".css",
  ".html",
  ".htm",
  ".sql",
  ".sh",
  ".ps1",
  ".py",
  ".go",
  ".rs",
  ".c",
  ".h",
  ".cpp",
  ".hpp"
]);

/**
 * 面向代码与中英文文档的轻量分词器：
 * - 拆分 camelCase / PascalCase / snake_case / kebab-case 标识符
 * - 对连续中文字符提取单字与双字 bigram，兼顾精确词与模糊匹配
 */
export function tokenizeForRag(input: string): string[] {
  const tokens: string[] = [];
  const asciiMatches = input.match(/[A-Za-z0-9_]+/g);
  if (asciiMatches) {
    for (const raw of asciiMatches) {
      const lower = raw.toLowerCase();
      tokens.push(lower);
      // 拆分 camelCase / snake_case 子词
      const subParts = raw
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[_\s]+/)
        .map((p) => p.toLowerCase())
        .filter((p) => p.length >= 2);
      if (subParts.length > 1) {
        for (const p of subParts) {
          tokens.push(p);
        }
      }
    }
  }

  const cjkRuns = input.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i += 1) {
        tokens.push(run[i]!);
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens;
}

export function chunkTextByLines(
  relPath: string,
  content: string,
  chunkLines = 40,
  overlapLines = 8
): Array<{ path: string; startLine: number; endLine: number; text: string }> {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (lines.length === 0) {
    return [];
  }
  const step = Math.max(1, chunkLines - overlapLines);
  const chunks: Array<{ path: string; startLine: number; endLine: number; text: string }> = [];

  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + chunkLines);
    const slice = lines.slice(start, end);
    const text = slice.join("\n").trim();
    if (text.length > 0) {
      chunks.push({
        path: relPath,
        startLine: start + 1,
        endLine: end,
        text
      });
    }
    if (end >= lines.length) {
      break;
    }
  }
  return chunks;
}

export class Bm25Index {
  private readonly rootDir: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly chunkLines: number;
  private readonly overlapLines: number;
  private readonly ignoreDirs: Set<string>;

  private chunks: RagChunk[] = [];
  private docFreq = new Map<string, number>();
  private avgDocLen = 0;
  private stats: RagIndexStats;

  constructor(options: Bm25IndexOptions) {
    this.rootDir = options.rootDir;
    this.maxFiles = options.maxFiles ?? 600;
    this.maxFileBytes = options.maxFileBytes ?? 256 * 1024;
    this.chunkLines = options.chunkLines ?? 40;
    this.overlapLines = options.overlapLines ?? 8;
    this.ignoreDirs = new Set([
      ...DEFAULT_IGNORE_DIRS,
      ...(options.ignoreDirs ?? [])
    ]);
    this.stats = {
      rootDir: this.rootDir,
      fileCount: 0,
      chunkCount: 0,
      indexedAt: new Date(0).toISOString()
    };
  }

  getStats(): RagIndexStats {
    return { ...this.stats };
  }

  getChunks(): readonly RagChunk[] {
    return this.chunks;
  }

  async rebuild(): Promise<RagIndexStats> {
    const realRoot = await realpath(this.rootDir);
    const collectedPaths: Array<{ absPath: string; relPath: string }> = [];

    const walk = async (dir: string): Promise<void> => {
      if (collectedPaths.length >= this.maxFiles) {
        return;
      }
      const entries = await readdir(dir, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (collectedPaths.length >= this.maxFiles) {
          break;
        }
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (this.ignoreDirs.has(entry.name) || entry.name.startsWith(".")) {
            continue;
          }
          const realSub = await realpath(abs).catch(() => undefined);
          if (!realSub || !isInsideRoot(realRoot, realSub) || isSensitivePath(realRoot, realSub)) {
            continue;
          }
          await walk(realSub);
          continue;
        }

        if (!entry.isFile()) {
          continue;
        }
        const ext = extname(entry.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext)) {
          continue;
        }
        const realFile = await realpath(abs).catch(() => undefined);
        if (!realFile || !isInsideRoot(realRoot, realFile) || isSensitivePath(realRoot, realFile)) {
          continue;
        }
        const rel = relative(realRoot, realFile).replace(/\\/g, "/");
        collectedPaths.push({ absPath: realFile, relPath: rel });
      }
    };

    await walk(realRoot);

    const nextChunks: RagChunk[] = [];
    const nextDf = new Map<string, number>();
    let totalTokens = 0;
    let fileCount = 0;

    for (const file of collectedPaths) {
      const info = await stat(file.absPath).catch(() => undefined);
      if (!info || info.size > this.maxFileBytes) {
        continue;
      }
      const raw = await readFile(file.absPath, "utf-8").catch(() => undefined);
      if (raw === undefined || raw.includes("\0")) {
        continue;
      }
      fileCount += 1;

      const rawChunks = chunkTextByLines(
        file.relPath,
        raw,
        this.chunkLines,
        this.overlapLines
      );
      for (const rc of rawChunks) {
        // 将文件路径也纳入分词，提升按文件名/模块名检索的命中率
        const tokens = tokenizeForRag(`${rc.path}\n${rc.text}`);
        if (tokens.length === 0) {
          continue;
        }
        const termFreqs = new Map<string, number>();
        for (const tok of tokens) {
          termFreqs.set(tok, (termFreqs.get(tok) ?? 0) + 1);
        }
        for (const term of termFreqs.keys()) {
          nextDf.set(term, (nextDf.get(term) ?? 0) + 1);
        }
        totalTokens += tokens.length;
        nextChunks.push({
          id: nextChunks.length,
          path: rc.path,
          startLine: rc.startLine,
          endLine: rc.endLine,
          text: rc.text,
          tokens,
          termFreqs
        });
      }
    }

    this.chunks = nextChunks;
    this.docFreq = nextDf;
    this.avgDocLen = nextChunks.length > 0 ? totalTokens / nextChunks.length : 0;
    this.stats = {
      rootDir: realRoot,
      fileCount,
      chunkCount: nextChunks.length,
      indexedAt: new Date().toISOString()
    };
    return this.getStats();
  }

  search(query: string, options: RagSearchOptions = {}): RagSearchHit[] {
    const trimmed = query.trim();
    if (!trimmed || this.chunks.length === 0) {
      return [];
    }

    const topK = Math.max(1, Math.min(20, Math.floor(options.topK ?? 5)));
    const maxSnippetChars = Math.max(120, Math.floor(options.maxSnippetChars ?? 800));
    const prefix = options.pathPrefix?.replace(/\\/g, "/").replace(/^\/+/, "");

    const queryTokens = Array.from(new Set(tokenizeForRag(trimmed)));
    if (queryTokens.length === 0) {
      return [];
    }

    const N = this.chunks.length;
    const avgLen = this.avgDocLen || 1;
    const k1 = 1.5;
    const b = 0.75;

    const scored: RagSearchHit[] = [];

    for (const chunk of this.chunks) {
      if (prefix && !chunk.path.startsWith(prefix)) {
        continue;
      }

      let score = 0;
      const matchedTerms: string[] = [];
      const docLen = chunk.tokens.length;

      for (const term of queryTokens) {
        const tf = chunk.termFreqs.get(term);
        if (!tf) {
          continue;
        }
        matchedTerms.push(term);
        const df = this.docFreq.get(term) ?? 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        const denom = tf + k1 * (1 - b + (b * docLen) / avgLen);
        score += idf * ((tf * (k1 + 1)) / denom);
      }

      if (score > 0) {
        const snippet =
          chunk.text.length > maxSnippetChars
            ? `${chunk.text.slice(0, maxSnippetChars)}\n...`
            : chunk.text;
        scored.push({
          path: chunk.path,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          score: Number(score.toFixed(4)),
          snippet,
          matchedTerms
        });
      }
    }

    scored.sort((a, bHit) => bHit.score - a.score);
    return scored.slice(0, topK);
  }
}
