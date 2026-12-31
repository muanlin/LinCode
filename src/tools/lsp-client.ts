/**
 * LinCode - 零依赖 Language Server Protocol (LSP) 客户端与工作区管理器
 *
 * 特点：
 * - 纯 Node.js 实现标准 JSON-RPC 2.0 `Content-Length` 字节帧编解码；
 * - 按文件扩展名按需懒启动对应 Language Server（TypeScript / Python / C/C++ / Go / Rust）；
 * - 支持 `textDocument/publishDiagnostics`、`definition`、`references`、`hover`；
 * - 当本机未安装 `typescript-language-server` 时，对 `.ts`/`.tsx` 诊断自动优雅降级到本地 `tsc --noEmit`；
 * - `dispose()` 幂等关闭所有语言服务子进程，绝不残留僵尸进程。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isInsideRoot, isSensitivePath, resolveSafeExistingPath } from "../core/path-guard.ts";
import type { LspDiagnosticItem, LspDiagnosticsResult } from "../contracts/services.ts";

export type { LspDiagnosticItem, LspDiagnosticsResult };

export interface LspServerSpec {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly extensions: readonly string[];
  readonly languageId: string;
}

export interface LspLocationItem {
  readonly path: string;
  readonly line: number; // 1-based
  readonly column: number; // 1-based
}

export const BUILTIN_LSP_SERVERS: readonly LspServerSpec[] = [
  {
    id: "typescript",
    command: process.platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    languageId: "typescript"
  },
  {
    id: "python",
    command: process.platform === "win32" ? "pyright-langserver.cmd" : "pyright-langserver",
    args: ["--stdio"],
    extensions: [".py"],
    languageId: "python"
  },
  {
    id: "clangd",
    command: "clangd",
    args: [],
    extensions: [".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"],
    languageId: "cpp"
  },
  {
    id: "gopls",
    command: "gopls",
    args: ["serve"],
    extensions: [".go"],
    languageId: "go"
  },
  {
    id: "rust-analyzer",
    command: "rust-analyzer",
    args: [],
    extensions: [".rs"],
    languageId: "rust"
  }
];

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string | undefined;
  method?: string | undefined;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown } | undefined;
}

/**
 * 编码标准 LSP JSON-RPC 帧（`Content-Length: <bytes>\r\n\r\n<body>`）。
 */
export function encodeLspFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf-8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

/**
 * 增量解析 LSP `Content-Length` 帧，返回已解析消息与剩余未完整字节。
 */
export function parseLspFrames(buffer: Buffer): { messages: JsonRpcMessage[]; rest: Buffer } {
  const messages: JsonRpcMessage[] = [];
  let offset = 0;

  while (offset < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n\r\n", offset, "ascii");
    if (headerEnd < 0) {
      break;
    }
    const headerText = buffer.subarray(offset, headerEnd).toString("ascii");
    const match = /content-length:\s*(\d+)/i.exec(headerText);
    if (!match?.[1]) {
      offset = headerEnd + 4;
      continue;
    }
    const contentLength = Number.parseInt(match[1], 10);
    const bodyStart = headerEnd + 4;
    const bodyEnd = bodyStart + contentLength;
    if (bodyEnd > buffer.length) {
      break;
    }
    const bodyText = buffer.subarray(bodyStart, bodyEnd).toString("utf-8");
    try {
      const parsed = JSON.parse(bodyText) as JsonRpcMessage;
      messages.push(parsed);
    } catch {
      // 忽略损坏帧
    }
    offset = bodyEnd;
  }

  return { messages, rest: offset > 0 ? buffer.subarray(offset) : buffer };
}

function mapLspSeverity(sev: unknown): LspDiagnosticItem["severity"] {
  if (sev === 1) return "error";
  if (sev === 2) return "warning";
  if (sev === 3) return "info";
  return "hint";
}

function uriToRelPath(uri: string, workspaceDir: string): string {
  try {
    const abs = fileURLToPath(uri);
    const rel = relative(workspaceDir, abs).replace(/\\/g, "/");
    return rel || abs;
  } catch {
    return uri;
  }
}

export class LspClientConnection {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly workspaceDir: string;
  private nextId = 1;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly diagnosticsByUri = new Map<string, LspDiagnosticItem[]>();
  private readonly diagWaiters = new Map<string, Array<() => void>>();
  private readonly openedVersions = new Map<string, number>();
  private closed = false;

  constructor(proc: ChildProcessWithoutNullStreams, workspaceDir: string) {
    this.proc = proc;
    this.workspaceDir = workspaceDir;

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
      const { messages, rest } = parseLspFrames(this.rxBuffer);
      this.rxBuffer = rest;
      for (const msg of messages) {
        this.handleMessage(msg);
      }
    });

    this.proc.stderr.resume();
    this.proc.on("exit", () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("LSP 语言服务进程已退出"));
      }
      this.pending.clear();
    });
  }

  isAlive(): boolean {
    return !this.closed && this.proc.exitCode === null;
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (msg.id !== undefined && msg.method === undefined) {
      const idNum = Number(msg.id);
      const pending = this.pending.get(idNum);
      if (pending) {
        this.pending.delete(idNum);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(`LSP 错误 (${msg.error.code}): ${msg.error.message}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.method === "textDocument/publishDiagnostics" && msg.params && typeof msg.params === "object") {
      const p = msg.params as { uri?: unknown; diagnostics?: unknown };
      if (typeof p.uri !== "string" || !Array.isArray(p.diagnostics)) {
        return;
      }
      const relPath = uriToRelPath(p.uri, this.workspaceDir);
      const items: LspDiagnosticItem[] = [];
      for (const raw of p.diagnostics) {
        if (!raw || typeof raw !== "object") continue;
        const d = raw as Record<string, unknown>;
        const range = d["range"] as { start?: { line?: number; character?: number } } | undefined;
        const line = (range?.start?.line ?? 0) + 1;
        const column = (range?.start?.character ?? 0) + 1;
        const message = typeof d["message"] === "string" ? d["message"] : "";
        if (!message) continue;
        items.push({
          path: relPath,
          line,
          column,
          severity: mapLspSeverity(d["severity"]),
          code: d["code"] !== undefined ? String(d["code"]) : undefined,
          source: typeof d["source"] === "string" ? d["source"] : undefined,
          message
        });
      }
      this.diagnosticsByUri.set(p.uri, items);
      const waiters = this.diagWaiters.get(p.uri);
      if (waiters) {
        this.diagWaiters.delete(p.uri);
        for (const fn of waiters) fn();
      }
    }
  }

  request(method: string, params: unknown, timeoutMs = 8_000): Promise<unknown> {
    if (!this.isAlive()) {
      return Promise.reject(new Error("LSP 连接已关闭"));
    }
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`LSP 请求 ${method} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.proc.stdin.write(encodeLspFrame({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.isAlive()) {
      return;
    }
    this.proc.stdin.write(encodeLspFrame({ jsonrpc: "2.0", method, params }));
  }

  async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.workspaceDir).href;
    await this.request("initialize", {
      processId: process.pid,
      rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: {},
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: {},
          references: {}
        }
      }
    });
    this.notify("initialized", {});
  }

  async syncDocument(absPath: string, languageId: string): Promise<string> {
    const uri = pathToFileURL(absPath).href;
    const text = await readFile(absPath, "utf-8");
    const prevVersion = this.openedVersions.get(uri);
    if (prevVersion === undefined) {
      this.openedVersions.set(uri, 1);
      this.notify("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text }
      });
    } else {
      const nextVer = prevVersion + 1;
      this.openedVersions.set(uri, nextVer);
      this.notify("textDocument/didChange", {
        textDocument: { uri, version: nextVer },
        contentChanges: [{ text }]
      });
    }
    return uri;
  }

  waitForDiagnostics(uri: string, waitMs = 1_200): Promise<readonly LspDiagnosticItem[]> {
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        resolvePromise(this.diagnosticsByUri.get(uri) ?? []);
      }, waitMs);
      const list = this.diagWaiters.get(uri) ?? [];
      list.push(() => {
        clearTimeout(timer);
        resolvePromise(this.diagnosticsByUri.get(uri) ?? []);
      });
      this.diagWaiters.set(uri, list);
    });
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.notify("exit", null);
    } catch {
      // ignore
    }
    try {
      this.proc.kill();
    } catch {
      // ignore
    }
  }
}

/**
 * 解析 `tsc --noEmit` 的标准输出行（如 `src/a.ts(12,5): error TS2322: ...`）。
 */
export function parseTscDiagnostics(output: string, filterRelPath?: string): LspDiagnosticItem[] {
  const items: LspDiagnosticItem[] = [];
  const normFilter = filterRelPath?.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
  const lineRe = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;

  for (const rawLine of output.split(/\r?\n/)) {
    const m = lineRe.exec(rawLine.trim());
    if (!m) continue;
    const relPath = m[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
    if (normFilter && relPath.toLowerCase() !== normFilter) {
      continue;
    }
    items.push({
      path: relPath,
      line: Number.parseInt(m[2]!, 10),
      column: Number.parseInt(m[3]!, 10),
      severity: m[4] === "warning" ? "warning" : "error",
      code: m[5],
      source: "tsc",
      message: m[6]!
    });
  }
  return items;
}

function runTscFallback(workspaceDir: string, filterRelPath?: string): Promise<LspDiagnosticsResult> {
  const localTsc = join(workspaceDir, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(localTsc) || !existsSync(join(workspaceDir, "tsconfig.json"))) {
    return Promise.resolve({
      source: "unavailable",
      diagnostics: [],
      note: "未检测到本地 Language Server，且当前工作区未配置本地 TypeScript 编译器。"
    });
  }
  return new Promise((resolvePromise) => {
    const proc = spawn(process.execPath, [localTsc, "--noEmit", "--pretty", "false"], {
      cwd: workspaceDir,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const outChunks: Buffer[] = [];
    proc.stdout.on("data", (c: Buffer) => outChunks.push(c));
    proc.stderr.on("data", (c: Buffer) => outChunks.push(c));
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolvePromise({
        source: "tsc-fallback",
        diagnostics: [],
        note: "tsc --noEmit 回退检查超时"
      });
    }, 20_000);
    proc.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ source: "unavailable", diagnostics: [] });
    });
    proc.on("close", () => {
      clearTimeout(timer);
      const output = Buffer.concat(outChunks).toString("utf-8");
      const diagnostics = parseTscDiagnostics(output, filterRelPath);
      resolvePromise({
        source: "tsc-fallback",
        serverId: "tsc",
        diagnostics
      });
    });
  });
}

export interface LspSymbolEntry {
  readonly name: string;
  readonly kind: string;
  readonly path: string;
  readonly line: number; // 1-based
}

const LSP_SYMBOL_KINDS: Readonly<Record<number, string>> = {
  1: "file", 2: "module", 3: "namespace", 4: "package", 5: "class", 6: "method",
  7: "property", 8: "field", 9: "constructor", 10: "enum", 11: "interface",
  12: "function", 13: "variable", 14: "constant", 23: "struct", 26: "type"
};

const OUTLINE_SKIP_DIRS = new Set([".git", "node_modules", "dist", "coverage", "build", "target", ".venv", "__pycache__"]);
const OUTLINE_SOURCE_EXTS = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".java", ".md"
]);

/** 零依赖静态符号大纲提取（无可用 Language Server 时回退使用） */
export function extractStaticSymbols(relPath: string, content: string): LspSymbolEntry[] {
  const ext = extname(relPath).toLowerCase();
  const lines = content.split(/\r?\n/);
  const items: LspSymbolEntry[] = [];
  const push = (kind: string, name: string | undefined, line: number): void => {
    const clean = name?.trim();
    if (clean) items.push({ kind, name: clean, path: relPath, line });
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const lineNo = i + 1;
    if (ext === ".md") {
      const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (m) push(`h${m[1]!.length}`, m[2], lineNo);
      continue;
    }
    if (ext === ".py") {
      const cls = /^\s*class\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) { push("class", cls[1], lineNo); continue; }
      const fn = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line);
      if (fn) push("function", fn[1], lineNo);
      continue;
    }
    if (ext === ".go") {
      const fn = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn) { push("function", fn[1], lineNo); continue; }
      const tp = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line);
      if (tp) push(tp[2]!, tp[1], lineNo);
      continue;
    }
    if (ext === ".rs") {
      const m = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod|type)\s+([A-Za-z_]\w*)/.exec(line);
      if (m) push(m[1] === "fn" ? "function" : m[1]!, m[2], lineNo);
      continue;
    }
    if (ext === ".c" || ext === ".h" || ext === ".cpp" || ext === ".hpp" || ext === ".java") {
      const cls = /^\s*(?:public|private|protected|abstract|final|static|\s)*(class|interface|enum|struct)\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) { push(cls[1]!, cls[2], lineNo); continue; }
      const fn = /^\s*(?:[A-Za-z_][\w:<>,*&[\]\s]+?)\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/.exec(line);
      if (fn && !["if", "for", "while", "switch", "catch"].includes(fn[1]!)) push("function", fn[1], lineNo);
      continue;
    }
    // JS / TS 家族
    const tsMatch = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(class|interface|type|enum|function)\s+([A-Za-z_$][\w$]*)/.exec(line);
    if (tsMatch) {
      push(tsMatch[1]!, tsMatch[2], lineNo);
      continue;
    }
    const constFn = /^\s*export\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b)/.exec(line);
    if (constFn) {
      push("function", constFn[1], lineNo);
      continue;
    }
    const exportConst = /^\s*export\s+const\s+([A-Z][A-Z0-9_]*|[\w$]+Key)\b/.exec(line);
    if (exportConst) {
      push("constant", exportConst[1], lineNo);
    }
  }
  return items;
}

function flattenDocumentSymbols(raw: unknown, relPath: string, out: LspSymbolEntry[], prefix = ""): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec["name"] === "string" ? rec["name"] : "";
    if (!name) continue;
    const kindNum = typeof rec["kind"] === "number" ? rec["kind"] : 0;
    const kind = LSP_SYMBOL_KINDS[kindNum] ?? "symbol";
    const locRange = (rec["selectionRange"] ?? rec["range"] ?? (rec["location"] as { range?: unknown } | undefined)?.range) as
      | { start?: { line?: number } }
      | undefined;
    const line = (locRange?.start?.line ?? 0) + 1;
    const fullName = prefix ? `${prefix}.${name}` : name;
    out.push({ name: fullName, kind, path: relPath, line });
    if (Array.isArray(rec["children"])) {
      flattenDocumentSymbols(rec["children"], relPath, out, fullName);
    }
  }
}

async function scanStaticWorkspaceSymbols(workspaceDir: string, query: string): Promise<LspSymbolEntry[]> {
  const realRoot = await realpath(workspaceDir);
  const q = query.trim().toLowerCase();
  const hits: LspSymbolEntry[] = [];
  const queue: string[] = [realRoot];
  let filesScanned = 0;

  while (queue.length > 0 && filesScanned < 200 && hits.length < 50) {
    const dir = queue.shift()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesScanned >= 200 || hits.length >= 50) break;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!OUTLINE_SKIP_DIRS.has(entry.name)) {
          queue.push(abs);
        }
        continue;
      }
      if (!entry.isFile() || !OUTLINE_SOURCE_EXTS.has(extname(entry.name).toLowerCase())) {
        continue;
      }
      let realFile: string;
      try {
        realFile = await realpath(abs);
        if (!isInsideRoot(realRoot, realFile) || isSensitivePath(realRoot, realFile)) continue;
        const st = await stat(realFile);
        if (st.size > 256 * 1024) continue;
      } catch {
        continue;
      }
      filesScanned += 1;
      try {
        const content = await readFile(realFile, "utf-8");
        const rel = relative(realRoot, realFile).replace(/\\/g, "/");
        for (const sym of extractStaticSymbols(rel, content)) {
          if (!q || sym.name.toLowerCase().includes(q)) {
            hits.push(sym);
            if (hits.length >= 50) break;
          }
        }
      } catch {
        continue;
      }
    }
  }
  return hits;
}

export class LspWorkspaceManager {
  private readonly workspaceDir: string;
  private readonly specs: readonly LspServerSpec[];
  private readonly connections = new Map<string, LspClientConnection>();
  private readonly failedServers = new Set<string>();

  constructor(workspaceDir: string, customServers?: readonly LspServerSpec[]) {
    this.workspaceDir = resolve(workspaceDir);
    this.specs = customServers && customServers.length > 0
      ? [...customServers, ...BUILTIN_LSP_SERVERS]
      : BUILTIN_LSP_SERVERS;
  }

  findSpecForFile(filePath: string): LspServerSpec | undefined {
    const ext = extname(filePath).toLowerCase();
    return this.specs.find((s) => s.extensions.includes(ext));
  }

  private async getOrStartConnection(spec: LspServerSpec): Promise<LspClientConnection | undefined> {
    const existing = this.connections.get(spec.id);
    if (existing?.isAlive()) {
      return existing;
    }
    if (this.failedServers.has(spec.id)) {
      return undefined;
    }

    try {
      const proc = spawn(spec.command, [...spec.args], {
        cwd: this.workspaceDir,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32" && spec.command.endsWith(".cmd")
      });
      await new Promise<void>((resolveStart, rejectStart) => {
        proc.once("spawn", () => resolveStart());
        proc.once("error", (err) => rejectStart(err));
      });
      const conn = new LspClientConnection(proc, this.workspaceDir);
      await conn.initialize();
      this.connections.set(spec.id, conn);
      return conn;
    } catch {
      this.failedServers.add(spec.id);
      return undefined;
    }
  }

  async getDiagnostics(
    relPath?: string,
    options?: {
      readonly lspOnly?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<LspDiagnosticsResult> {
    if (options?.signal?.aborted) {
      return { source: "unavailable", diagnostics: [] };
    }
    if (!relPath) {
      if (options?.lspOnly === true) {
        return { source: "unavailable", diagnostics: [] };
      }
      return await runTscFallback(this.workspaceDir);
    }
    const absPath = await resolveSafeExistingPath(this.workspaceDir, relPath);
    const spec = this.findSpecForFile(absPath);
    if (spec) {
      const work = async (): Promise<LspDiagnosticsResult | undefined> => {
        const conn = await this.getOrStartConnection(spec);
        if (!conn) return undefined;
        const uri = await conn.syncDocument(absPath, spec.languageId);
        const diagnostics = await conn.waitForDiagnostics(uri, options?.timeoutMs);
        return { source: "lsp", serverId: spec.id, diagnostics };
      };
      if (options?.timeoutMs !== undefined && options.timeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onAbort: (() => void) | undefined;
        const fallback: LspDiagnosticsResult = { source: "lsp", serverId: spec.id, diagnostics: [] };
        const raced = await Promise.race([
          work(),
          new Promise<LspDiagnosticsResult>((resolveTimeout) => {
            timer = setTimeout(() => resolveTimeout(fallback), options.timeoutMs);
            timer.unref?.();
            if (options.signal) {
              onAbort = () => resolveTimeout(fallback);
              options.signal.addEventListener("abort", onAbort, { once: true });
            }
          })
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
          if (options.signal && onAbort) {
            options.signal.removeEventListener("abort", onAbort);
          }
        });
        if (raced) {
          return raced;
        }
      } else {
        const res = await work();
        if (res) {
          return res;
        }
      }
    }

    if (options?.lspOnly === true) {
      return { source: "unavailable", diagnostics: [] };
    }

    const ext = extname(absPath).toLowerCase();
    if (ext === ".ts" || ext === ".tsx" || ext === ".mts" || ext === ".cts") {
      const normRel = relative(this.workspaceDir, absPath).replace(/\\/g, "/");
      return await runTscFallback(this.workspaceDir, normRel);
    }

    return {
      source: "unavailable",
      diagnostics: [],
      note: `未找到支持 '${ext || relPath}' 的本地 Language Server（可安装对应 LSP 如 typescript-language-server / pyright / clangd）。`
    };
  }

  async querySymbol(params: {
    action: "definition" | "references" | "hover" | "outline" | "workspace_symbols";
    path?: string | undefined;
    query?: string | undefined;
    line?: number | undefined; // 1-based
    character?: number | undefined; // 1-based
  }): Promise<{ ok: boolean; text: string; locations?: readonly LspLocationItem[]; symbols?: readonly LspSymbolEntry[] }> {
    if (params.action === "workspace_symbols") {
      const query = params.query?.trim() ?? "";
      if (!query) {
        return { ok: false, text: "workspace_symbols 需要提供非空 query 参数。" };
      }
      const aliveConn = Array.from(this.connections.values()).find((c) => c.isAlive());
      if (aliveConn) {
        try {
          const raw = await aliveConn.request("workspace/symbol", { query });
          if (Array.isArray(raw) && raw.length > 0) {
            const symbols: LspSymbolEntry[] = [];
            for (const item of raw.slice(0, 50)) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              const name = typeof rec["name"] === "string" ? rec["name"] : "";
              const loc = rec["location"] as { uri?: string; range?: { start?: { line?: number } } } | undefined;
              if (!name || !loc?.uri) continue;
              symbols.push({
                name,
                kind: LSP_SYMBOL_KINDS[typeof rec["kind"] === "number" ? rec["kind"] : 0] ?? "symbol",
                path: uriToRelPath(loc.uri, this.workspaceDir),
                line: (loc.range?.start?.line ?? 0) + 1
              });
            }
            if (symbols.length > 0) {
              return {
                ok: true,
                text: symbols.map((s) => `${s.path}:${s.line} [${s.kind}] ${s.name}`).join("\n"),
                symbols
              };
            }
          }
        } catch {
          // 回退静态符号搜索
        }
      }
      const symbols = await scanStaticWorkspaceSymbols(this.workspaceDir, query);
      if (symbols.length === 0) {
        return { ok: true, text: `(未找到匹配 '${query}' 的符号)`, symbols: [] };
      }
      return {
        ok: true,
        text: `[static-fallback] 共找到 ${symbols.length} 个符号：\n${symbols.map((s) => `${s.path}:${s.line} [${s.kind}] ${s.name}`).join("\n")}`,
        symbols
      };
    }

    if (!params.path) {
      return { ok: false, text: `${params.action} 需要提供 path 参数。` };
    }
    const absPath = await resolveSafeExistingPath(this.workspaceDir, params.path);
    const relPath = relative(this.workspaceDir, absPath).replace(/\\/g, "/");
    const spec = this.findSpecForFile(absPath);

    if (params.action === "outline") {
      if (spec) {
        const conn = await this.getOrStartConnection(spec);
        if (conn) {
          try {
            const uri = await conn.syncDocument(absPath, spec.languageId);
            const raw = await conn.request("textDocument/documentSymbol", { textDocument: { uri } });
            const symbols: LspSymbolEntry[] = [];
            flattenDocumentSymbols(raw, relPath, symbols);
            if (symbols.length > 0) {
              return {
                ok: true,
                text: symbols.map((s) => `L${s.line} [${s.kind}] ${s.name}`).join("\n"),
                symbols
              };
            }
          } catch {
            // 回退静态大纲提取
          }
        }
      }
      const content = await readFile(absPath, "utf-8");
      const symbols = extractStaticSymbols(relPath, content);
      if (symbols.length === 0) {
        return { ok: true, text: `(未在 ${relPath} 中提取到顶层符号)`, symbols: [] };
      }
      return {
        ok: true,
        text: `[static-fallback] ${relPath} 大纲 (${symbols.length} 项)：\n${symbols.map((s) => `L${s.line} [${s.kind}] ${s.name}`).join("\n")}`,
        symbols
      };
    }

    if (!spec) {
      return { ok: false, text: `不支持该文件类型的 LSP 符号查询: ${params.path}` };
    }
    const conn = await this.getOrStartConnection(spec);
    if (!conn) {
      return {
        ok: false,
        text: `本地未安装或无法启动 Language Server (${spec.command})，无法执行 ${params.action}。`
      };
    }

    const uri = await conn.syncDocument(absPath, spec.languageId);
    const position = {
      line: Math.max(0, (params.line ?? 1) - 1),
      character: Math.max(0, (params.character ?? 1) - 1)
    };

    if (params.action === "hover") {
      const res = (await conn.request("textDocument/hover", {
        textDocument: { uri },
        position
      })) as { contents?: unknown } | null;
      if (!res || !res.contents) {
        return { ok: true, text: "(该位置无悬停类型信息)" };
      }
      const contents = res.contents;
      let text = "";
      if (typeof contents === "string") {
        text = contents;
      } else if (typeof contents === "object" && contents !== null && "value" in contents) {
        text = String((contents as { value: unknown }).value);
      } else if (Array.isArray(contents)) {
        text = contents
          .map((c) => (typeof c === "string" ? c : typeof c === "object" && c && "value" in c ? String((c as { value: unknown }).value) : ""))
          .filter(Boolean)
          .join("\n");
      }
      return { ok: true, text: text.trim() || "(无悬停内容)" };
    }

    const method = params.action === "definition" ? "textDocument/definition" : "textDocument/references";
    const reqParams =
      params.action === "references"
        ? { textDocument: { uri }, position, context: { includeDeclaration: true } }
        : { textDocument: { uri }, position };
    const raw = await conn.request(method, reqParams);
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const locations: LspLocationItem[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const targetUri = typeof obj["uri"] === "string" ? obj["uri"] : typeof obj["targetUri"] === "string" ? obj["targetUri"] : undefined;
      const range = (obj["range"] ?? obj["targetSelectionRange"]) as
        | { start?: { line?: number; character?: number } }
        | undefined;
      if (!targetUri) continue;
      locations.push({
        path: uriToRelPath(targetUri, this.workspaceDir),
        line: (range?.start?.line ?? 0) + 1,
        column: (range?.start?.character ?? 0) + 1
      });
    }
    if (locations.length === 0) {
      return { ok: true, text: `(未找到 ${params.action} 结果)`, locations: [] };
    }
    const formatted = locations
      .slice(0, 50)
      .map((loc) => `${loc.path}:${loc.line}:${loc.column}`)
      .join("\n");
    return { ok: true, text: formatted, locations };
  }

  dispose(): void {
    for (const conn of this.connections.values()) {
      conn.dispose();
    }
    this.connections.clear();
  }
}
