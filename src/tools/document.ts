/**
 * LinCode - 通用文档读写与格式转换工具集 (read_document / export_document / convert_document)
 *
 * 分层引擎策略：
 * - `.md` / `.html`：直接读写；
 * - `.docx` / `.xlsx` / `.pptx`：内置纯 TS OOXML 引擎（零第三方依赖，毫秒级、无弹窗）；
 * - `.pdf` 导出：优先 Windows 自带 Microsoft Edge / Chrome Headless -> LibreOffice -> 可选 Windows Office COM；
 * - 已有 `.docx`/`.doc`/`.xlsx`/`.xls` 高保真转 `.pdf` 或旧版 `.doc`/`.xls` 读取：可选 Windows Office COM。
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import type { FileChangeDiffRecord } from "../contracts/services.ts";
import { defineRichTool, type ToolDefinition, type ToolRichOutput } from "../contracts/tool.ts";
import {
  extractDocxMarkdown,
  extractOfficeDocumentMarkdown,
  extractPptxMarkdown,
  extractXlsxMarkdown,
  generateDocxBuffer,
  generateXlsxBuffer,
  parseMarkdownTablesToSheets,
  type XlsxSheetInput
} from "../core/shared/ooxml.ts";
import {
  convertFileToPdfViaLibreOffice,
  detectHeadlessBrowser,
  detectLibreOffice,
  extractPdfTextBestEffort,
  renderHtmlToPdf,
  renderMarkdownToPrintHtml
} from "./document-pdf.ts";
import {
  convertLegacyOfficeToModernBuffer,
  convertWithExcelCom,
  convertWithWordCom
} from "./document-office-com.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/shared/path-guard.ts";

export interface DocumentToolsOptions {
  rootDir: string;
  allowOfficeCom?: boolean | undefined;
  browserPath?: string | undefined;
  timeoutMs?: number | undefined;
  maxReadChars?: number | undefined;
  onFileWritten?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

const DEFAULT_MAX_READ_CHARS = 48_000;

async function writeDocumentAtomic(targetAbs: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(targetAbs), { recursive: true });
  const tempPath = `${targetAbs}.lincode-tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, targetAbs);
  } catch (err: unknown) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

function mimeForDocumentExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".md":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}

function parseSheetsArg(raw: unknown): XlsxSheetInput[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("参数校验失败: sheets 必须是非空工作表数组");
  }
  const sheets: XlsxSheetInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`参数校验失败: sheets[${i}] 必须是对象`);
    }
    const rec = item as Record<string, unknown>;
    const name =
      typeof rec["name"] === "string" && rec["name"].trim() !== ""
        ? rec["name"].trim()
        : `Sheet${i + 1}`;
    const headers = Array.isArray(rec["headers"])
      ? rec["headers"].map((h) => String(h ?? ""))
      : undefined;
    const rawRows = rec["rows"];
    if (!Array.isArray(rawRows)) {
      throw new Error(`参数校验失败: sheets[${i}].rows 必须是二维数组`);
    }
    const rows: (string | number | boolean | null)[][] = [];
    for (const r of rawRows) {
      if (!Array.isArray(r)) {
        throw new Error(`参数校验失败: sheets[${i}].rows 的每一项必须是数组`);
      }
      rows.push(
        r.map((cell) => {
          if (
            cell === null ||
            typeof cell === "string" ||
            typeof cell === "number" ||
            typeof cell === "boolean"
          ) {
            return cell;
          }
          return cell === undefined ? null : String(cell);
        })
      );
    }
    sheets.push({ name, ...(headers ? { headers } : {}), rows });
  }
  return sheets;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}\n\n... [文档内容已截断，原文共 ${text.length} 字符]`;
}

/**
 * 只读文档读取工具：支持 `.docx` / `.xlsx` / `.pptx` / `.pdf` 及可选 Windows COM 读取旧版 `.doc` / `.xls`。
 */
export function createReadDocumentTool(options: DocumentToolsOptions): ToolDefinition {
  const maxReadChars = options.maxReadChars ?? DEFAULT_MAX_READ_CHARS;
  const allowOfficeCom = options.allowOfficeCom !== false;

  return {
    name: "read_document",
    description:
      "读取工作区内的办公与富文档（.docx / .xlsx / .pptx / .pdf / .doc / .xls），" +
      "自动提取为结构化 Markdown 正文或表格。",
    metadata: { readOnly: true, category: "tool", shortDescription: "读取办公与富文档" },
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "工作区内文档相对路径" },
        maxRowsPerSheet: {
          type: "number",
          description: "读取 .xlsx/.xls 时每个工作表最大行数（默认 500）"
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      const maxRows =
        typeof args["maxRowsPerSheet"] === "number" &&
        Number.isInteger(args["maxRowsPerSheet"]) &&
        args["maxRowsPerSheet"] > 0
          ? Math.min(2000, args["maxRowsPerSheet"])
          : 500;

      const absPath = await resolveSafeExistingPath(options.rootDir, rawPath);
      const st = await stat(absPath);
      if (!st.isFile()) {
        throw new Error(`路径 '${rawPath}' 不是普通文件`);
      }

      const ext = extname(absPath).toLowerCase();
      if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx") {
        const buf = await readFile(absPath);
        const extracted =
          ext === ".xlsx"
            ? { kind: "xlsx" as const, markdown: extractXlsxMarkdown(buf, { maxRowsPerSheet: maxRows }) }
            : extractOfficeDocumentMarkdown(absPath, buf);
        if (!extracted) {
          throw new Error(`无法解析文档 '${rawPath}'`);
        }
        return truncateText(
          `[文档: ${rawPath} (${extracted.kind.toUpperCase()}, ${st.size} 字节)]\n\n${extracted.markdown || "(文档无文本内容)"}`,
          maxReadChars
        );
      }

      if (ext === ".pdf") {
        const extracted = await extractPdfTextBestEffort(absPath, {
          timeoutMs: options.timeoutMs,
          signal
        });
        const body = extracted.text
          ? extracted.text
          : extracted.note ?? "(未提取到文本内容)";
        return truncateText(
          `[PDF 文档: ${rawPath} (${st.size} 字节, 引擎: ${extracted.engine})]\n\n${body}`,
          maxReadChars
        );
      }

      if (ext === ".doc" || ext === ".xls") {
        if (!allowOfficeCom || process.platform !== "win32") {
          throw new Error(
            `读取旧版二进制 ${ext} 文件需要 Windows 本机 Office COM 支持（allowOfficeCom=true）`
          );
        }
        const modernBuf = await convertLegacyOfficeToModernBuffer(
          absPath,
          ext === ".doc" ? "doc" : "xls",
          { timeoutMs: options.timeoutMs, signal }
        );
        const md =
          ext === ".doc"
            ? extractDocxMarkdown(modernBuf)
            : extractXlsxMarkdown(modernBuf, { maxRowsPerSheet: maxRows });
        return truncateText(
          `[旧版 Office 文档: ${rawPath} (${st.size} 字节, 引擎: office-com)]\n\n${md || "(文档无文本内容)"}`,
          maxReadChars
        );
      }

      // 纯文本 / Markdown / CSV 兜底直接读取
      const rawText = await readFile(absPath, "utf8");
      return truncateText(`[文档: ${rawPath} (${st.size} 字节)]\n\n${rawText}`, maxReadChars);
    }
  };
}

/**
 * 富文档导出工具：支持直接生成 `.md` / `.html` / `.docx` / `.xlsx` / `.pdf` 并广播 Artifact 卡片。
 */
export function createExportDocumentTool(options: DocumentToolsOptions): ToolDefinition {
  const allowOfficeCom = options.allowOfficeCom !== false;

  return defineRichTool({
    name: "export_document",
    description:
      "在工作区生成标准文档（.md / .html / .docx / .xlsx / .pdf），并作为可下载富产物推送给前端。" +
      "生成 .docx/.pdf/.md/.html 请提供 markdown 内容；生成 .xlsx 可提供 sheets 数组（支持以 '=' 开头的原生 Excel 公式）或含 Markdown 表格的 content。",
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "目标相对路径（如 reports/summary.docx、out/bom.xlsx、out/spec.pdf）"
        },
        format: {
          type: "string",
          enum: ["md", "html", "docx", "xlsx", "pdf"],
          description: "可选；省略时根据 path 扩展名自动推断"
        },
        title: { type: "string", description: "可选文档标题" },
        content: { type: "string", description: "Markdown 文档正文（.md/.html/.docx/.pdf 或表格 .xlsx）" },
        sheets: {
          type: "array",
          description: "生成 .xlsx 时的结构化工作表数组：[{ name, headers?, rows }]",
          items: { type: "object" }
        },
        engine: {
          type: "string",
          enum: ["auto", "ooxml", "browser", "office-com"],
          description: "可选渲染引擎：默认 auto（.docx/.xlsx 用纯 OOXML，.pdf 优先 Edge/Chrome Headless）"
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolRichOutput> {
      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      const ext = extname(rawPath).toLowerCase();
      const rawFormat = typeof args["format"] === "string" ? args["format"].toLowerCase() : "";
      const format = (rawFormat || ext.replace(/^\./, "")) as "md" | "html" | "docx" | "xlsx" | "pdf";
      if (!["md", "html", "docx", "xlsx", "pdf"].includes(format)) {
        throw new Error(`不支持的导出格式 '${format}'，仅支持 md / html / docx / xlsx / pdf`);
      }

      const title = typeof args["title"] === "string" ? args["title"].trim() : undefined;
      const content = typeof args["content"] === "string" ? args["content"] : "";
      const engine = (typeof args["engine"] === "string" ? args["engine"] : "auto") as
        | "auto"
        | "ooxml"
        | "browser"
        | "office-com";

      const targetAbs = await resolveSafeWritePath(options.rootDir, rawPath);
      await mkdir(dirname(targetAbs), { recursive: true });

      let usedEngine = "direct";
      let sizeBytes = 0;

      if (format === "md") {
        if (!content) {
          throw new Error("导出 .md 必须提供非空 content");
        }
        const text = title && !content.trimStart().startsWith("# ") ? `# ${title}\n\n${content}` : content;
        await writeDocumentAtomic(targetAbs, text);
        sizeBytes = Buffer.byteLength(text, "utf8");
        usedEngine = "markdown-utf8";
      } else if (format === "html") {
        if (!content) {
          throw new Error("导出 .html 必须提供非空 content");
        }
        const html = content.trimStart().startsWith("<!DOCTYPE") || content.trimStart().startsWith("<html")
          ? content
          : renderMarkdownToPrintHtml(content, title);
        await writeDocumentAtomic(targetAbs, html);
        sizeBytes = Buffer.byteLength(html, "utf8");
        usedEngine = "html-print";
      } else if (format === "docx") {
        if (!content) {
          throw new Error("导出 .docx 必须提供非空 Markdown content");
        }
        const buf = generateDocxBuffer({ title, markdown: content });
        await writeDocumentAtomic(targetAbs, buf);
        sizeBytes = buf.length;
        usedEngine = "ooxml-pure";
      } else if (format === "xlsx") {
        let sheets: XlsxSheetInput[];
        if (args["sheets"] !== undefined) {
          sheets = parseSheetsArg(args["sheets"]);
        } else if (content.trim() !== "") {
          sheets = parseMarkdownTablesToSheets(content, title || "Sheet1");
          if (sheets.length === 0) {
            throw new Error("未在 content 中检测到 Markdown 表格，请提供 sheets 参数或标准 Markdown 表格");
          }
        } else {
          throw new Error("导出 .xlsx 必须提供 sheets 参数或包含 Markdown 表格的 content");
        }
        const buf = generateXlsxBuffer({ sheets });
        await writeDocumentAtomic(targetAbs, buf);
        sizeBytes = buf.length;
        usedEngine = "ooxml-pure";
      } else {
        // format === "pdf"
        if (!content) {
          throw new Error("导出 .pdf 必须提供非空 Markdown 或 HTML content");
        }
        const html = content.trimStart().startsWith("<!DOCTYPE") || content.trimStart().startsWith("<html")
          ? content
          : renderMarkdownToPrintHtml(content, title);

        if (engine === "office-com") {
          if (!allowOfficeCom || process.platform !== "win32") {
            throw new Error("当前环境未启用 Windows Office COM 引擎");
          }
          const tempDocxPath = `${targetAbs}.tmp.docx`;
          try {
            await writeFile(tempDocxPath, generateDocxBuffer({ title, markdown: content }));
            await convertWithWordCom(tempDocxPath, targetAbs, "pdf", {
              timeoutMs: options.timeoutMs,
              signal
            });
            usedEngine = "word-com";
          } finally {
            const { rm } = await import("node:fs/promises");
            await rm(tempDocxPath, { force: true }).catch(() => {});
          }
        } else if (detectHeadlessBrowser(options.browserPath)) {
          const pdfRes = await renderHtmlToPdf(html, targetAbs, {
            title,
            browserPath: options.browserPath,
            timeoutMs: options.timeoutMs,
            signal
          });
          usedEngine = pdfRes.engine;
        } else if (allowOfficeCom && process.platform === "win32") {
          const tempDocxPath = `${targetAbs}.tmp.docx`;
          try {
            await writeFile(tempDocxPath, generateDocxBuffer({ title, markdown: content }));
            await convertWithWordCom(tempDocxPath, targetAbs, "pdf", {
              timeoutMs: options.timeoutMs,
              signal
            });
            usedEngine = "word-com";
          } finally {
            const { rm } = await import("node:fs/promises");
            await rm(tempDocxPath, { force: true }).catch(() => {});
          }
        } else {
          throw new Error(
            "未检测到可用的 PDF 渲染引擎（Microsoft Edge / Chrome / Windows Office COM），无法导出 PDF"
          );
        }

        const st = await stat(targetAbs);
        sizeBytes = st.size;
      }

      if (options.onFileWritten) {
        options.onFileWritten({
          path: rawPath,
          kind: "create",
          addedLines: 1,
          removedLines: 0,
          diffLines: [`+ [导出文档 ${format.toUpperCase()}] ${rawPath} (${sizeBytes} 字节, 引擎: ${usedEngine})`]
        });
      }

      const mimeType = mimeForDocumentExt(`.${format}`);
      const artifactKind = format === "md" ? "markdown" : "file";
      return {
        output: `成功导出文档 ${rawPath}（格式: ${format.toUpperCase()}，大小: ${sizeBytes} 字节，引擎: ${usedEngine}）`,
        artifacts: [
          {
            id: `doc-${Date.now().toString(36)}`,
            kind: artifactKind,
            title: title || basename(rawPath),
            mimeType,
            path: rawPath,
            ...(format === "md" && content.length <= 16_000 ? { content } : {}),
            metadata: { format, sizeBytes, engine: usedEngine }
          }
        ]
      };
    }
  });
}

/**
 * 已有文档格式转换工具（如 `.docx -> .pdf`、`.xlsx -> .pdf`、`.md -> .pdf/.docx`、`.doc -> .docx`）。
 */
export function createConvertDocumentTool(options: DocumentToolsOptions): ToolDefinition {
  const allowOfficeCom = options.allowOfficeCom !== false;

  return defineRichTool({
    name: "convert_document",
    description:
      "转换工作区内已有文档的格式（支持 .md -> .docx/.pdf/.html，.docx/.doc -> .pdf/.docx/.md，.xlsx/.xls -> .pdf/.xlsx/.md，.pptx -> .pdf/.md）。" +
      "转换已有 Office 模板为 PDF 时优先使用高保真引擎（Windows Office COM 或 LibreOffice），不可用时自动回退至 OOXML+无头浏览器。",
    parameters: {
      type: "object",
      properties: {
        sourcePath: { type: "string", description: "源文件相对路径" },
        targetPath: { type: "string", description: "目标文件相对路径（扩展名决定目标格式）" },
        engine: {
          type: "string",
          enum: ["auto", "ooxml", "browser", "office-com"],
          description: "可选转换引擎，默认 auto"
        }
      },
      required: ["sourcePath", "targetPath"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolRichOutput> {
      const sourcePath = args["sourcePath"];
      const targetPath = args["targetPath"];
      if (typeof sourcePath !== "string" || sourcePath.trim() === "") {
        throw new Error("参数校验失败: sourcePath 必须是非空字符串");
      }
      if (typeof targetPath !== "string" || targetPath.trim() === "") {
        throw new Error("参数校验失败: targetPath 必须是非空字符串");
      }
      const engine = (typeof args["engine"] === "string" ? args["engine"] : "auto") as
        | "auto"
        | "ooxml"
        | "browser"
        | "office-com";

      const srcAbs = await resolveSafeExistingPath(options.rootDir, sourcePath);
      const dstAbs = await resolveSafeWritePath(options.rootDir, targetPath);
      await mkdir(dirname(dstAbs), { recursive: true });

      const srcExt = extname(srcAbs).toLowerCase();
      const dstExt = extname(dstAbs).toLowerCase();
      let usedEngine = "auto";
      let fallbackNote: string | undefined;

      if (srcExt === ".md" || srcExt === ".txt") {
        const md = await readFile(srcAbs, "utf8");
        if (dstExt === ".docx") {
          await writeDocumentAtomic(dstAbs, generateDocxBuffer({ markdown: md }));
          usedEngine = "ooxml-pure";
        } else if (dstExt === ".html") {
          await writeDocumentAtomic(dstAbs, renderMarkdownToPrintHtml(md, basename(sourcePath, srcExt)));
          usedEngine = "html-print";
        } else if (dstExt === ".pdf") {
          const html = renderMarkdownToPrintHtml(md, basename(sourcePath, srcExt));
          const pdfRes = await renderHtmlToPdf(html, dstAbs, {
            browserPath: options.browserPath,
            timeoutMs: options.timeoutMs,
            signal
          });
          usedEngine = pdfRes.engine;
        } else {
          throw new Error(`不支持将 ${srcExt} 转换为 ${dstExt}`);
        }
      } else if (srcExt === ".html" || srcExt === ".htm") {
        if (dstExt !== ".pdf") {
          throw new Error(`目前仅支持将 ${srcExt} 转换为 .pdf`);
        }
        const html = await readFile(srcAbs, "utf8");
        const pdfRes = await renderHtmlToPdf(html, dstAbs, {
          browserPath: options.browserPath,
          timeoutMs: options.timeoutMs,
          signal
        });
        usedEngine = pdfRes.engine;
      } else if (srcExt === ".docx" || srcExt === ".doc") {
        if (dstExt === ".pdf") {
          let converted = false;
          let comErrMsg: string | undefined;
          if (
            (engine === "auto" || engine === "office-com") &&
            allowOfficeCom &&
            process.platform === "win32"
          ) {
            try {
              await convertWithWordCom(srcAbs, dstAbs, "pdf", {
                timeoutMs: options.timeoutMs,
                signal
              });
              usedEngine = "word-com";
              converted = true;
            } catch (err: unknown) {
              comErrMsg = err instanceof Error ? err.message : String(err);
              if (engine === "office-com") {
                throw err;
              }
            }
          }
          if (!converted && engine !== "office-com" && engine !== "browser" && detectLibreOffice()) {
            await convertFileToPdfViaLibreOffice(srcAbs, dirname(dstAbs), {
              timeoutMs: options.timeoutMs,
              signal
            });
            usedEngine = "libreoffice";
            converted = true;
          }
          if (!converted && engine !== "office-com" && srcExt === ".docx" && detectHeadlessBrowser(options.browserPath)) {
            const md = extractDocxMarkdown(await readFile(srcAbs));
            const pdfRes = await renderHtmlToPdf(
              renderMarkdownToPrintHtml(md, basename(sourcePath, srcExt)),
              dstAbs,
              { browserPath: options.browserPath, timeoutMs: options.timeoutMs, signal }
            );
            usedEngine = `ooxml+${pdfRes.engine}`;
            converted = true;
            if (comErrMsg) {
              fallbackNote = `Word COM 不可用（${comErrMsg}），已自动回退至 ${usedEngine}`;
            }
          }
          if (!converted) {
            throw new Error(
              comErrMsg
                ? `无法将 ${srcExt} 转换为 .pdf（Word COM 失败: ${comErrMsg}，且无可用回退引擎）`
                : `无法将 ${srcExt} 转换为 .pdf：未找到可用 Office COM / LibreOffice / 无头浏览器引擎`
            );
          }
        } else if (srcExt === ".doc" && dstExt === ".docx") {
          if (!allowOfficeCom || process.platform !== "win32") {
            throw new Error("将旧版 .doc 转换为 .docx 需要 Windows 本机 Word COM 支持");
          }
          await convertWithWordCom(srcAbs, dstAbs, "docx", { timeoutMs: options.timeoutMs, signal });
          usedEngine = "word-com";
        } else if (srcExt === ".docx" && dstExt === ".md") {
          const md = extractDocxMarkdown(await readFile(srcAbs));
          await writeDocumentAtomic(dstAbs, md);
          usedEngine = "ooxml-pure";
        } else {
          throw new Error(`不支持将 ${srcExt} 转换为 ${dstExt}`);
        }
      } else if (srcExt === ".xlsx" || srcExt === ".xls") {
        if (dstExt === ".pdf") {
          let converted = false;
          let comErrMsg: string | undefined;
          if (
            (engine === "auto" || engine === "office-com") &&
            allowOfficeCom &&
            process.platform === "win32"
          ) {
            try {
              await convertWithExcelCom(srcAbs, dstAbs, "pdf", {
                timeoutMs: options.timeoutMs,
                signal
              });
              usedEngine = "excel-com";
              converted = true;
            } catch (err: unknown) {
              comErrMsg = err instanceof Error ? err.message : String(err);
              if (engine === "office-com") {
                throw err;
              }
            }
          }
          if (!converted && engine !== "office-com" && engine !== "browser" && detectLibreOffice()) {
            await convertFileToPdfViaLibreOffice(srcAbs, dirname(dstAbs), {
              timeoutMs: options.timeoutMs,
              signal
            });
            usedEngine = "libreoffice";
            converted = true;
          }
          if (!converted && engine !== "office-com" && srcExt === ".xlsx" && detectHeadlessBrowser(options.browserPath)) {
            const md = extractXlsxMarkdown(await readFile(srcAbs));
            const pdfRes = await renderHtmlToPdf(
              renderMarkdownToPrintHtml(md, basename(sourcePath, srcExt)),
              dstAbs,
              { browserPath: options.browserPath, timeoutMs: options.timeoutMs, signal }
            );
            usedEngine = `ooxml+${pdfRes.engine}`;
            converted = true;
            if (comErrMsg) {
              fallbackNote = `Excel COM 不可用（${comErrMsg}），已自动回退至 ${usedEngine}`;
            }
          }
          if (!converted) {
            throw new Error(
              comErrMsg
                ? `无法将 ${srcExt} 转换为 .pdf（Excel COM 失败: ${comErrMsg}，且无可用回退引擎）`
                : `无法将 ${srcExt} 转换为 .pdf：未找到可用 Excel COM / LibreOffice / 无头浏览器引擎`
            );
          }
        } else if (srcExt === ".xls" && dstExt === ".xlsx") {
          if (!allowOfficeCom || process.platform !== "win32") {
            throw new Error("将旧版 .xls 转换为 .xlsx 需要 Windows 本机 Excel COM 支持");
          }
          await convertWithExcelCom(srcAbs, dstAbs, "xlsx", { timeoutMs: options.timeoutMs, signal });
          usedEngine = "excel-com";
        } else if (srcExt === ".xlsx" && dstExt === ".md") {
          const md = extractXlsxMarkdown(await readFile(srcAbs));
          await writeDocumentAtomic(dstAbs, md);
          usedEngine = "ooxml-pure";
        } else {
          throw new Error(`不支持将 ${srcExt} 转换为 ${dstExt}`);
        }
      } else if (srcExt === ".pptx") {
        if (dstExt === ".md") {
          const md = extractPptxMarkdown(await readFile(srcAbs));
          await writeDocumentAtomic(dstAbs, md);
          usedEngine = "ooxml-pure";
        } else if (dstExt === ".pdf") {
          if (detectLibreOffice() && engine !== "browser") {
            await convertFileToPdfViaLibreOffice(srcAbs, dirname(dstAbs), {
              timeoutMs: options.timeoutMs,
              signal
            });
            usedEngine = "libreoffice";
          } else if (detectHeadlessBrowser(options.browserPath)) {
            const md = extractPptxMarkdown(await readFile(srcAbs));
            const pdfRes = await renderHtmlToPdf(
              renderMarkdownToPrintHtml(md, basename(sourcePath, srcExt)),
              dstAbs,
              { browserPath: options.browserPath, timeoutMs: options.timeoutMs, signal }
            );
            usedEngine = `ooxml+${pdfRes.engine}`;
          } else {
            throw new Error("无法将 .pptx 转换为 .pdf：未找到可用 LibreOffice 或无头浏览器引擎");
          }
        } else {
          throw new Error(`不支持将 .pptx 转换为 ${dstExt}`);
        }
      } else {
        throw new Error(`暂不支持从 '${srcExt}' 进行文档转换`);
      }

      const st = await stat(dstAbs);
      if (options.onFileWritten) {
        options.onFileWritten({
          path: targetPath,
          kind: "create",
          addedLines: 1,
          removedLines: 0,
          diffLines: [`+ [转换文档 ${srcExt} -> ${dstExt}] ${targetPath} (${st.size} 字节, 引擎: ${usedEngine})`]
        });
      }

      return {
        output:
          `已将 ${sourcePath} 转换为 ${targetPath}（大小: ${st.size} 字节，引擎: ${usedEngine}）` +
          (fallbackNote ? `；${fallbackNote}` : ""),
        artifacts: [
          {
            id: `conv-${Date.now().toString(36)}`,
            kind: dstExt === ".md" ? "markdown" : "file",
            title: basename(targetPath),
            mimeType: mimeForDocumentExt(dstExt),
            path: targetPath,
            metadata: { sourcePath, sizeBytes: st.size, engine: usedEngine }
          }
        ]
      };
    }
  });
}
