/**
 * LinCode - P7-1 受控文件写入工具 (write_file)
 *
 * 必须配合策略审批使用；只允许在工作目录内写入受限大小的 UTF-8 文本文件。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { FileChangeDiffRecord } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { countDiffStats, formatUnifiedDiff } from "./diff.ts";
import { resolveSafeWritePath } from "./path-guard.ts";

export interface FilesWriteOptions {
  rootDir: string;
  maxWriteBytes?: number | undefined;
  onFileWritten?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

const DEFAULT_MAX_WRITE_BYTES = 65_536;

export function createWriteFileTool(options: FilesWriteOptions): ToolDefinition {
  const maxBytes = options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;

  return {
    name: "write_file",
    description: "将文本内容写入工作目录内指定文件（受策略审批与路径边界保护）。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对于工作目录的目标文件路径" },
        content: { type: "string", description: "要写入的 UTF-8 文本内容" }
      },
      required: ["path", "content"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path" && key !== "content") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      const content = args["content"];
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (typeof content !== "string") {
        throw new Error("参数校验失败: content 必须是字符串");
      }

      const byteLen = Buffer.byteLength(content, "utf-8");
      if (byteLen > maxBytes) {
        throw new Error(`写入拒绝: 内容大小 (${byteLen} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      const targetFile = await resolveSafeWritePath(options.rootDir, rawPath);
      let oldText: string | null = null;
      if (options.onFileWritten) {
        try {
          oldText = await readFile(targetFile, "utf-8");
        } catch {
          oldText = null;
        }
      }
      await mkdir(dirname(targetFile), { recursive: true });
      await writeFile(targetFile, content, "utf-8");

      if (options.onFileWritten) {
        const diffLines = formatUnifiedDiff(oldText, content, 40);
        const { addedLines, removedLines } = countDiffStats(diffLines);
        options.onFileWritten({
          path: rawPath,
          kind: oldText === null ? "create" : "write",
          addedLines,
          removedLines,
          diffLines
        });
      }

      return `成功写入 ${rawPath} (${byteLen} 字节)`;
    }
  };
}
