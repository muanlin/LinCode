/**
 * LinCode - 只读文件工具
 *
 * 安全边界：
 * 1. 所有路径均先 resolve 再 realpath，使用 path.relative 检查是否仍在工作目录内
 *    （防御 `../` 越界、Windows 跨盘符绝对路径与符号链接逃逸）
 * 2. 拒绝读取敏感文件（如 `.env`、`.git/`）
 * 3. 限制最大列举条目数与最大读取字节数，避免撑爆上下文
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { ImageMediaType } from "../contracts/model.ts";
import { defineRichTool, type ToolDefinition, type ToolRichOutput } from "../contracts/tool.ts";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";
import { describeMissingPath } from "./path-suggest.ts";

export interface FilesReadOptions {
  rootDir: string;
  maxEntries?: number | undefined;
  /** read_file 单页最多返回的字节数（默认 50 KiB），可经 tool-files-read 插件配置调整 */
  maxReadBytes?: number | undefined;
  /** read_file 单页最多返回的行数（默认 2000），可经 tool-files-read 插件配置调整 */
  maxLines?: number | undefined;
}

const DEFAULT_MAX_ENTRIES = 100;
const DEFAULT_MAX_READ_BYTES = 50 * 1024;
const DEFAULT_MAX_LINES = 2000;
/** 单行超过该字符数时截断显示，避免一行超长内容占满整页 */
const MAX_LINE_CHARS = 2000;
/** 源文件体积硬上限：超过则要求改用 code_search 定位后再按行读取 */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const IGNORED_NAMES = new Set([".git", "node_modules"]);

export function createListFilesTool(options: FilesReadOptions): ToolDefinition {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;

  return {
    name: "list_files",
    description: "列出工作目录内指定相对路径下的文件和子目录（只读，最多返回受限条目）。",
    metadata: { readOnly: true, category: "tool", shortDescription: "列出工作目录文件" },
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对于工作目录的路径，默认为 '.'"
        }
      },
      required: [],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"] ?? ".";
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      const targetDir = await resolveSafeExistingPath(options.rootDir, rawPath);
      const info = await stat(targetDir);
      if (!info.isDirectory()) {
        throw new Error(`目标路径 '${rawPath}' 不是目录`);
      }

      const entries = await readdir(targetDir, { withFileTypes: true });
      const visible = entries
        .filter((e) => !IGNORED_NAMES.has(e.name))
        .sort((a, b) => a.name.localeCompare(b.name));

      const truncated = visible.length > maxEntries;
      const lines = visible.slice(0, maxEntries).map((e) => {
        const suffix = e.isDirectory() ? "/" : "";
        return `${e.name}${suffix}`;
      });

      if (lines.length === 0) {
        return "(目录为空)";
      }
      if (truncated) {
        lines.push(`... (已截断，仅展示前 ${maxEntries} 项，共 ${visible.length} 项)`);
      }
      return lines.join("\n");
    }
  };
}

export function createReadFileTool(options: FilesReadOptions): ToolDefinition {
  const maxAllowedBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  const maxAllowedLines = options.maxLines ?? DEFAULT_MAX_LINES;

  return {
    name: "read_file",
    description:
      "读取工作目录内指定文件的文本内容（只读）。大文件按行分页：返回带行号的文本，" +
      "用 offset 指定起始行、limit 指定最多返回行数；输出末尾会提示如何继续读取下一页。",
    metadata: { readOnly: true, category: "tool", shortDescription: "按行分页读取文件" },
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对于工作目录的文件路径"
        },
        offset: {
          type: "number",
          description: "可选，起始行号（从 1 开始，默认 1）"
        },
        limit: {
          type: "number",
          description: `可选，最多返回的行数（上限 ${maxAllowedLines}）`
        },
        maxBytes: {
          type: "number",
          description: `可选，本次最多读取的字节数（上限 ${maxAllowedBytes}）`
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path" && key !== "maxBytes" && key !== "offset" && key !== "limit") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      let byteBudget = maxAllowedBytes;
      if (args["maxBytes"] !== undefined) {
        const reqLimit = args["maxBytes"];
        if (typeof reqLimit !== "number" || !Number.isInteger(reqLimit) || reqLimit <= 0) {
          throw new Error("参数校验失败: maxBytes 必须是正整数");
        }
        byteBudget = Math.min(reqLimit, maxAllowedBytes);
      }

      let offset = 1;
      if (args["offset"] !== undefined) {
        const reqOffset = args["offset"];
        if (typeof reqOffset !== "number" || !Number.isInteger(reqOffset) || reqOffset < 1) {
          throw new Error("参数校验失败: offset 必须是 >= 1 的整数");
        }
        offset = reqOffset;
      }

      let lineLimit = maxAllowedLines;
      if (args["limit"] !== undefined) {
        const reqLines = args["limit"];
        if (typeof reqLines !== "number" || !Number.isInteger(reqLines) || reqLines <= 0) {
          throw new Error("参数校验失败: limit 必须是正整数");
        }
        lineLimit = Math.min(reqLines, maxAllowedLines);
      }

      let targetFile: string;
      try {
        targetFile = await resolveSafeExistingPath(options.rootDir, rawPath);
      } catch (err: unknown) {
        if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(await describeMissingPath(options.rootDir, rawPath));
        }
        throw err;
      }
      const info = await stat(targetFile);
      if (!info.isFile()) {
        throw new Error(`目标路径 '${rawPath}' 不是普通文件`);
      }
      if (info.size > MAX_SOURCE_BYTES) {
        throw new Error(
          `文件过大（${info.size} 字节，上限 ${MAX_SOURCE_BYTES} 字节），请先用 code_search 定位后再按行读取`
        );
      }

      let source: string;
      try {
        // 严格解码：非法 UTF-8 说明不是可编辑的文本文件
        source = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(targetFile));
      } catch {
        throw new Error(`文件 '${rawPath}' 不是 UTF-8 文本，无法按文本读取`);
      }
      if (source.startsWith("\uFEFF")) {
        source = source.slice(1);
      }
      // 二进制文件（图片、可执行文件等）中常含 NUL 字节，交给模型只会污染上下文
      if (source.includes("\0")) {
        throw new Error(
          `文件 '${rawPath}' 含二进制内容，无法按文本读取（若为 PNG/JPEG/WebP/GIF 图片请改用 read_image）`
        );
      }

      const allLines = source.split(/\r?\n/);
      // 末尾换行会产生一个空尾行，不计入文件行数
      if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
        allLines.pop();
      }
      const totalLines = allLines.length;

      if (totalLines === 0) {
        return "(空文件)";
      }
      if (offset > totalLines) {
        return `(起始行 ${offset} 超出文件范围：文件共 ${totalLines} 行)`;
      }

      const out: string[] = [];
      let usedBytes = 0;
      let lastLineNumber = offset - 1;
      let stoppedByBytes = false;

      for (let index = offset - 1; index < totalLines && out.length < lineLimit; index += 1) {
        let text = allLines[index]!;
        if (text.length > MAX_LINE_CHARS) {
          text = `${text.slice(0, MAX_LINE_CHARS)}… [该行共 ${text.length} 个字符，已截断]`;
        }
        const line = `${index + 1}\t${text}`;
        const lineBytes = Buffer.byteLength(line, "utf-8") + 1;
        if (out.length > 0 && usedBytes + lineBytes > byteBudget) {
          stoppedByBytes = true;
          break;
        }
        out.push(line);
        usedBytes += lineBytes;
        lastLineNumber = index + 1;
      }

      const result = out.join("\n");
      const reachedEnd = lastLineNumber >= totalLines && !stoppedByBytes;
      // 调用方显式指定 limit 时按需截取属于预期行为，只在因默认上限或字节预算提前停止时提示续读位置
      const explicitLimit = args["limit"] !== undefined;
      if (reachedEnd || (!stoppedByBytes && explicitLimit)) {
        return result;
      }

      const totalBytes = Buffer.byteLength(source, "utf-8");
      return (
        `${result}\n... [已截断：显示第 ${offset}-${lastLineNumber} 行，文件共 ${totalLines} 行 / ${totalBytes} 字节；` +
        `继续读取请设置 offset=${lastLineNumber + 1}]`
      );
    }
  };
}

async function fileDigest(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

export function createFileInfoTool({ rootDir }: FilesReadOptions): ToolDefinition {
  return {
    name: "file_info",
    description: "查询工作区文件或目录的类型、大小和修改时间。文件可选计算 SHA-256。",
    metadata: { readOnly: true },
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, sha256: { type: "boolean" } },
      required: ["path"],
      additionalProperties: false
    },
    async execute({ path, sha256 }, signal) {
      if (typeof path !== "string" || !path.trim()) throw new Error("path 必须是非空字符串");
      const file = await resolveSafeExistingPath(rootDir, path);
      const info = await stat(file);
      return JSON.stringify({
        path,
        type: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other",
        sizeBytes: info.isFile() ? info.size : undefined,
        modifiedAt: info.mtime.toISOString(),
        sha256: sha256 === true && info.isFile() ? await fileDigest(file, signal) : undefined
      });
    }
  };
}

export function createCompareFilesTool({ rootDir }: FilesReadOptions): ToolDefinition {
  return {
    name: "compare_files",
    description: "按大小与 SHA-256 判断两个文件内容是否一致，支持二进制文件。",
    metadata: { readOnly: true },
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, targetPath: { type: "string" } },
      required: ["path", "targetPath"],
      additionalProperties: false
    },
    async execute({ path, targetPath }, signal) {
      const inspect = async (raw: unknown) => {
        if (typeof raw !== "string" || !raw.trim()) throw new Error("文件路径必须是非空字符串");
        const file = await resolveSafeExistingPath(rootDir, raw);
        const info = await stat(file);
        if (!info.isFile()) throw new Error("只能比较普通文件");
        return { file, size: info.size };
      };
      const [a, b] = await Promise.all([inspect(path), inspect(targetPath)]);
      const identical = a.size === b.size && await fileDigest(a.file, signal) === await fileDigest(b.file, signal);
      return JSON.stringify({ identical, sizeBytes: a.size, targetSizeBytes: b.size });
    }
  };
}

const MAX_READ_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_EXTENSION_MEDIA_TYPES: Readonly<Record<string, ImageMediaType>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif"
};

function matchesBytesAt(data: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (data.byteLength < offset + expected.length) return false;
  return expected.every((byte, idx) => data[offset + idx] === byte);
}

function matchesAsciiAt(data: Uint8Array, offset: number, text: string): boolean {
  if (data.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (data[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** 零依赖识别 PNG / JPEG / GIF / WebP 图片魔数 */
export function sniffImageMediaType(data: Uint8Array): ImageMediaType | undefined {
  if (matchesBytesAt(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (matchesBytesAt(data, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (matchesAsciiAt(data, 0, "GIF87a") || matchesAsciiAt(data, 0, "GIF89a")) return "image/gif";
  if (matchesAsciiAt(data, 0, "RIFF") && matchesAsciiAt(data, 8, "WEBP")) return "image/webp";
  return undefined;
}

/** 零依赖解析常见光栅图片宽高（解析失败返回 undefined，不阻断读取） */
export function parseImageDimensions(
  data: Uint8Array,
  mediaType: ImageMediaType
): { readonly width: number; readonly height: number } | undefined {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (mediaType === "image/png" && buf.length >= 24) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (mediaType === "image/gif" && buf.length >= 10) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height } : undefined;
  }
  if (mediaType === "image/webp" && buf.length >= 30) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X") {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
  }
  if (mediaType === "image/jpeg" && buf.length >= 4) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1]!;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2;
        continue;
      }
      const length = buf.readUInt16BE(offset + 2);
      if (length < 2) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (offset + 9 <= buf.length) {
          const height = buf.readUInt16BE(offset + 5);
          const width = buf.readUInt16BE(offset + 7);
          return width > 0 && height > 0 ? { width, height } : undefined;
        }
        break;
      }
      offset += 2 + length;
    }
  }
  return undefined;
}

export function createReadImageTool(options: FilesReadOptions): ToolDefinition {
  return defineRichTool({
    name: "read_image",
    description:
      "读取工作目录内的 PNG / JPEG / WebP / GIF 图片文件，并以原生多模态图像内容返回给模型查看（只读）。",
    metadata: { readOnly: true, category: "tool", shortDescription: "读取工作区图片" },
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "相对于工作目录的图片文件路径"
        }
      },
      required: ["path"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<ToolRichOutput> {
      for (const key of Object.keys(args)) {
        if (key !== "path") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }
      const rawPath = args["path"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }

      const extension = extname(rawPath).toLowerCase();
      const declared = IMAGE_EXTENSION_MEDIA_TYPES[extension];
      if (declared === undefined && extension !== "") {
        throw new Error(
          `无法读取 '${rawPath}'：不支持的图片扩展名 '${extension}'（仅支持 PNG/JPEG/WebP/GIF 或无扩展名图片）`
        );
      }

      let targetFile: string;
      try {
        targetFile = await resolveSafeExistingPath(options.rootDir, rawPath);
      } catch (err: unknown) {
        if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          throw new Error(await describeMissingPath(options.rootDir, rawPath));
        }
        throw err;
      }
      const info = await stat(targetFile);
      if (!info.isFile()) {
        throw new Error(`目标路径 '${rawPath}' 不是普通文件`);
      }
      if (info.size > MAX_READ_IMAGE_BYTES) {
        throw new Error(
          `图片 '${rawPath}' 体积过大（${info.size} 字节，上限 ${MAX_READ_IMAGE_BYTES} 字节），请先压缩或缩小尺寸后再读取`
        );
      }

      const buf = await readFile(targetFile);
      const sniffed = sniffImageMediaType(buf);
      if (sniffed === undefined) {
        throw new Error(`无法读取 '${rawPath}'：文件内容不是有效的 PNG/JPEG/WebP/GIF 图片`);
      }
      if (declared !== undefined && declared !== sniffed) {
        throw new Error(
          `无法读取 '${rawPath}'：扩展名 '${extension}' 声明为 ${declared}，但实际内容为 ${sniffed}`
        );
      }

      const dims = parseImageDimensions(buf, sniffed);
      const dimText = dims ? `, ${dims.width}x${dims.height} px` : "";
      return {
        output: `<path>${rawPath}</path>\n<type>image</type>\n<content>${sniffed}${dimText}, ${buf.byteLength} bytes</content>`,
        contentParts: [
          {
            type: "image",
            source: {
              type: "base64",
              mediaType: sniffed,
              data: buf.toString("base64")
            },
            alt: rawPath
          }
        ]
      };
    }
  });
}
