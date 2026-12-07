/**
 * LinCode - 打印级 Markdown -> HTML -> PDF 渲染引擎与 PDF 文本提取工具
 *
 * 分层策略：
 * 1. Markdown 转义并渲染为带 `@page` 打印排版的自包含 HTML（防脚本注入）；
 * 2. 优先调用本机预装无头浏览器（Windows 自带 Microsoft Edge / Chrome / Chromium）输出矢量 PDF；
 * 3. 支持探测 LibreOffice (`soffice`) 作为跨平台无头回退；
 * 4. PDF 文本提取：优先 `pdftotext`，兜底内置纯 Node 流提取（支持基础 FlateDecode 文本流）。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

export interface PdfRenderOptions {
  title?: string | undefined;
  browserPath?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface PdfRenderResult {
  engine: "edge-headless" | "chrome-headless" | "libreoffice";
  executablePath: string;
}

export interface PdfExtractResult {
  text: string;
  engine: "pdftotext" | "node-stream";
  note?: string | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderInlineMarkdownHtml(raw: string): string {
  const escaped = escapeHtml(raw);
  return escaped
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*\s][^*]*)\*/g, "<em>$1</em>");
}

function splitTableCells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableCells(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

/**
 * 将 Markdown 安全编译为适合 A4 打印/PDF 导出的自包含 HTML 文档（零 `<script>`）。
 */
export function renderMarkdownToPrintHtml(markdown: string, title?: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const bodyParts: string[] = [];

  if (title && title.trim() !== "") {
    const firstNonEmpty = lines.find((l) => l.trim() !== "")?.trim() ?? "";
    if (!firstNonEmpty.startsWith("# ")) {
      bodyParts.push(`<h1>${escapeHtml(title.trim())}</h1>`);
    }
  }

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langClass = lang ? ` class="lang-${escapeHtml(lang)}"` : "";
      bodyParts.push(`<pre><code${langClass}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length;
      bodyParts.push(`<h${level}>${renderInlineMarkdownHtml(heading[2]!.trim())}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      bodyParts.push("<hr/>");
      i += 1;
      continue;
    }

    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableCells(trimmed);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const r = lines[i]!.trim();
        if (!r || !r.includes("|")) break;
        rows.push(splitTableCells(r));
        i += 1;
      }
      const th = headers.map((h) => `<th>${renderInlineMarkdownHtml(h)}</th>`).join("");
      const trs = rows
        .map(
          (row) =>
            `<tr>${headers
              .map((_h, idx) => `<td>${renderInlineMarkdownHtml(row[idx] ?? "")}</td>`)
              .join("")}</tr>`
        )
        .join("");
      bodyParts.push(`<table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }

    if (trimmed.startsWith(">")) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      bodyParts.push(`<blockquote>${renderInlineMarkdownHtml(qLines.join(" "))}</blockquote>`);
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      bodyParts.push(
        `<ul>${items.map((item) => `<li>${renderInlineMarkdownHtml(item)}</li>`).join("")}</ul>`
      );
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      bodyParts.push(
        `<ol>${items.map((item) => `<li>${renderInlineMarkdownHtml(item)}</li>`).join("")}</ol>`
      );
      continue;
    }

    const paraLines: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!.trim();
      if (
        next === "" ||
        next.startsWith("#") ||
        next.startsWith("```") ||
        next.startsWith(">") ||
        /^[-*+]\s+/.test(next) ||
        /^\d+\.\s+/.test(next) ||
        /^(?:-{3,}|\*{3,}|_{3,})$/.test(next) ||
        (next.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    bodyParts.push(`<p>${renderInlineMarkdownHtml(paraLines.join(" "))}</p>`);
  }

  const safeTitle = escapeHtml(title?.trim() || "LinCode Document");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<title>${safeTitle}</title>
<style>
  @page { size: A4; margin: 18mm 16mm; }
  * { box-sizing: border-box; }
  body {
    font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", "Segoe UI", system-ui, sans-serif;
    font-size: 10.5pt;
    line-height: 1.65;
    color: #1e293b;
    margin: 0;
  }
  h1, h2, h3, h4, h5, h6 {
    color: #0f172a;
    margin-top: 1.2em;
    margin-bottom: 0.45em;
    break-after: avoid;
  }
  h1 { font-size: 19pt; border-bottom: 1.5px solid #cbd5e1; padding-bottom: 0.25em; }
  h2 { font-size: 14.5pt; border-bottom: 1px solid #e2e8f0; padding-bottom: 0.15em; }
  h3 { font-size: 12pt; }
  p { margin: 0.5em 0; }
  ul, ol { margin: 0.5em 0 0.7em 1.4em; padding: 0; }
  li { margin: 0.2em 0; }
  blockquote {
    margin: 0.7em 0;
    padding: 0.45em 0.9em;
    border-left: 3.5px solid #3b82f6;
    background: #f8fafc;
    color: #334155;
    break-inside: avoid;
  }
  code {
    font-family: "Cascadia Code", "Consolas", "Courier New", monospace;
    font-size: 9.2pt;
    background: #f1f5f9;
    padding: 0.1em 0.35em;
    border-radius: 3px;
  }
  pre {
    background: #f4f6f8;
    border: 1px solid #e2e8f0;
    border-radius: 5px;
    padding: 0.75em 0.9em;
    overflow-x: auto;
    break-inside: avoid;
  }
  pre code { background: transparent; padding: 0; font-size: 8.8pt; line-height: 1.5; }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 0.8em 0;
    font-size: 9.5pt;
  }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th, td {
    border: 1px solid #cbd5e1;
    padding: 6px 9px;
    text-align: left;
    vertical-align: top;
  }
  th { background: #eef2f7; font-weight: 600; color: #0f172a; }
  hr { border: none; border-top: 1px solid #cbd5e1; margin: 1.2em 0; }
</style>
</head>
<body>
${bodyParts.join("\n")}
</body>
</html>`;
}

/**
 * 探测本机可用的无头浏览器（Windows 优先自带 Microsoft Edge，其次 Chrome/Chromium）。
 */
export function detectHeadlessBrowser(customPath?: string): {
  kind: "edge-headless" | "chrome-headless";
  path: string;
} | undefined {
  if (customPath && existsSync(customPath)) {
    const kind = customPath.toLowerCase().includes("edge") ? "edge-headless" : "chrome-headless";
    return { kind, path: customPath };
  }

  const candidates: Array<{ kind: "edge-headless" | "chrome-headless"; path: string }> = [];
  if (process.platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"] ?? "";
    const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    candidates.push(
      { kind: "edge-headless", path: join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe") },
      { kind: "edge-headless", path: join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe") },
      { kind: "chrome-headless", path: join(programFiles, "Google", "Chrome", "Application", "chrome.exe") },
      { kind: "chrome-headless", path: join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe") }
    );
    if (localAppData) {
      candidates.push(
        { kind: "chrome-headless", path: join(localAppData, "Google", "Chrome", "Application", "chrome.exe") },
        { kind: "edge-headless", path: join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") }
      );
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      { kind: "chrome-headless", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      { kind: "edge-headless", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" }
    );
  } else {
    candidates.push(
      { kind: "chrome-headless", path: "/usr/bin/google-chrome" },
      { kind: "chrome-headless", path: "/usr/bin/chromium" },
      { kind: "chrome-headless", path: "/usr/bin/chromium-browser" },
      { kind: "edge-headless", path: "/usr/bin/microsoft-edge" }
    );
  }

  for (const c of candidates) {
    if (existsSync(c.path)) {
      return c;
    }
  }
  return undefined;
}

export function detectLibreOffice(): string | undefined {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
          "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe"
        ]
      : [
          "/usr/bin/soffice",
          "/usr/bin/libreoffice",
          "/Applications/LibreOffice.app/Contents/MacOS/soffice"
        ];
  for (const p of candidates) {
    if (existsSync(p)) {
      return p;
    }
  }
  return undefined;
}

function runSubprocessWithTimeout(
  executable: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal | undefined }
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new Error("操作已取消"));
      return;
    }

    const child = spawn(executable, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const killChild = (): void => {
      try {
        child.kill();
      } catch {
        // 忽略已退出进程
      }
    };

    const onAbort = (): void => {
      killChild();
      finish(() => rejectPromise(new Error("PDF 渲染被用户取消")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(() => rejectPromise(new Error(`子进程执行超时 (${options.timeoutMs}ms)`)));
    }, options.timeoutMs);

    child.on("error", (err) => {
      finish(() => rejectPromise(err));
    });

    child.on("close", (code) => {
      finish(() =>
        resolvePromise({
          code: code ?? -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8")
        })
      );
    });
  });
}

/**
 * 将 HTML 字符串渲染为目标绝对路径 `.pdf` 文件（校验 `%PDF-` 魔数头）。
 */
export async function renderHtmlToPdf(
  html: string,
  outputPdfAbsPath: string,
  options: PdfRenderOptions = {}
): Promise<PdfRenderResult> {
  const browser = detectHeadlessBrowser(options.browserPath);
  if (!browser) {
    throw new Error("未检测到 Microsoft Edge / Chrome 无头浏览器，无法通过浏览器引擎导出 PDF");
  }

  const tempDir = await mkdtemp(join(tmpdir(), "lincode-pdf-"));
  const htmlPath = join(tempDir, "document.html");
  const profileDir = join(tempDir, "profile");
  const absOut = resolve(outputPdfAbsPath);
  try {
    await writeFile(htmlPath, html, "utf8");
    const fileUrl = pathToFileURL(htmlPath).href;
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--disable-software-rasterizer",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
      "--no-pdf-header-footer",
      `--user-data-dir=${profileDir}`,
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
      `--print-to-pdf=${absOut}`,
      fileUrl
    ];

    const res = await runSubprocessWithTimeout(browser.path, args, {
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: options.signal
    });
    if (res.code !== 0 || !existsSync(absOut)) {
      throw new Error(
        `无头浏览器导出 PDF 失败 (exit=${res.code}): ${res.stderr.trim().slice(0, 300)}`
      );
    }
    const header = (await readFile(absOut)).subarray(0, 5).toString("ascii");
    if (!header.startsWith("%PDF-")) {
      throw new Error("导出的目标文件不是合法 PDF（缺少 %PDF- 文件头）");
    }
    return { engine: browser.kind, executablePath: browser.path };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 通过 LibreOffice Headless 将文档转换为 PDF（跨平台无头回退）。
 */
export async function convertFileToPdfViaLibreOffice(
  inputAbsPath: string,
  outputDirAbs: string,
  options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
): Promise<PdfRenderResult> {
  const soffice = detectLibreOffice();
  if (!soffice) {
    throw new Error("未检测到 LibreOffice (soffice)");
  }
  const res = await runSubprocessWithTimeout(
    soffice,
    ["--headless", "--convert-to", "pdf", "--outdir", outputDirAbs, inputAbsPath],
    {
      timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: options?.signal
    }
  );
  if (res.code !== 0) {
    throw new Error(`LibreOffice 转换 PDF 失败 (exit=${res.code}): ${res.stderr.trim().slice(0, 300)}`);
  }
  return { engine: "libreoffice", executablePath: soffice };
}

function unescapePdfLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\r")
    .replace(/\\t/g, "\t")
    .replace(/\\\(/g, "(")
    .replace(/\\\)/g, ")")
    .replace(/\\\\/g, "\\");
}

function extractTextFromPdfContentStream(content: string): string {
  const pieces: string[] = [];
  for (const m of content.matchAll(/\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:[^\]])*?)\]\s*TJ/g)) {
    if (m[1] !== undefined) {
      pieces.push(unescapePdfLiteral(m[1]));
    } else if (m[2] !== undefined) {
      let row = "";
      for (const inner of m[2].matchAll(/\(((?:\\.|[^\\()])*)\)/g)) {
        row += unescapePdfLiteral(inner[1] ?? "");
      }
      if (row) pieces.push(row);
    }
  }
  return pieces.join(" ").replace(/\s{2,}/g, " ").trim();
}

/**
 * 尽力从 PDF 提取纯文本：优先本机 `pdftotext`，否则使用内置纯 Node 轻量流解析兜底。
 */
export async function extractPdfTextBestEffort(
  pdfAbsPath: string,
  options?: { timeoutMs?: number | undefined; signal?: AbortSignal | undefined }
): Promise<PdfExtractResult> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  try {
    const res = await runSubprocessWithTimeout("pdftotext", ["-enc", "UTF-8", pdfAbsPath, "-"], {
      timeoutMs,
      signal: options?.signal
    });
    if (res.code === 0 && res.stdout.trim() !== "") {
      return { text: res.stdout.trim(), engine: "pdftotext" };
    }
  } catch {
    // 本机无 pdftotext，进入纯 Node 轻量提取兜底
  }

  const rawBuf = await readFile(pdfAbsPath);
  const latin = rawBuf.toString("latin1");
  const chunks: string[] = [];

  // 扫描 stream ... endstream 并尝试对 FlateDecode 流解压提取文字操作符
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let streamCount = 0;
  for (const m of latin.matchAll(streamRe)) {
    if (streamCount >= 200) break;
    streamCount += 1;
    const rawSlice = m[1] ?? "";
    const streamBuf = Buffer.from(rawSlice, "latin1");
    let decodedText = "";
    try {
      const inflated = inflateSync(streamBuf, { maxOutputLength: 2 * 1024 * 1024 });
      decodedText = inflated.toString("latin1");
    } catch {
      decodedText = rawSlice;
    }
    const extracted = extractTextFromPdfContentStream(decodedText);
    if (extracted) {
      chunks.push(extracted);
    }
  }

  const combined = chunks.join("\n").trim();
  if (combined !== "") {
    return { text: combined, engine: "node-stream" };
  }
  return {
    text: "",
    engine: "node-stream",
    note:
      "未能从该 PDF 直接提取纯文本（可能为扫描图片或复合 CID 字体编码，且本机未安装 pdftotext）。" +
      "建议通过 `@路径` 或附件功能将此 PDF 直接作为多模态文档发送给支持 PDF/视觉的模型读取。"
  };
}
