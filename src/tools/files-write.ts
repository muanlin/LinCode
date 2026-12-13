/**
 * LinCode - 工作区文件写入与管理工具
 *
 * 必须配合策略审批使用；write_file 只写入受限大小的 UTF-8 文本，复制和移动保留原始字节。
 */

import { dirname, resolve } from "node:path";
import { constants, copyFile, link, lstat, mkdir, readFile, realpath, stat, unlink } from "node:fs/promises";
import type { FileChangeDiffRecord } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import {
  atomicWriteTextFile,
  saveInterruptedWriteDraft,
  validateWriteIntegrity
} from "./atomic-write.ts";
import { countDiffStats, formatUnifiedDiff } from "./diff.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/shared/path-guard.ts";

export interface FilesWriteOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  maxWriteBytes?: number | undefined;
  onFileWritten?: ((change: Omit<FileChangeDiffRecord, "updatedAt">) => void) | undefined;
}

const DEFAULT_MAX_WRITE_BYTES = 524_288;

export function createWriteFileTool(options: FilesWriteOptions): ToolDefinition {
  const maxBytes = options.maxWriteBytes ?? DEFAULT_MAX_WRITE_BYTES;

  return {
    name: "write_file",
    description: "将文本内容写入工作目录内指定文件（受策略审批与路径边界保护）。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "相对于工作目录的目标文件路径" },
        content: { type: "string", description: "要写入的 UTF-8 文本内容" },
        allowPartial: {
          type: "boolean",
          description: "是否显式跳过残缺/省略内容完整性守卫（仅在确需写入片段或非完整语法文件时设为 true）"
        }
      },
      required: ["path", "content"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "path" && key !== "content" && key !== "allowPartial") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawPath = args["path"];
      const content = args["content"];
      const allowPartial = args["allowPartial"] === true;
      if (typeof rawPath !== "string" || rawPath.trim() === "") {
        throw new Error("参数校验失败: path 必须是非空字符串");
      }
      if (typeof content !== "string") {
        throw new Error("参数校验失败: content 必须是字符串");
      }
      if (args["allowPartial"] !== undefined && typeof args["allowPartial"] !== "boolean") {
        throw new Error("参数校验失败: allowPartial 必须是布尔值");
      }

      const byteLen = Buffer.byteLength(content, "utf-8");
      if (byteLen > maxBytes) {
        throw new Error(`写入拒绝: 内容大小 (${byteLen} 字节) 超过上限 (${maxBytes} 字节)`);
      }

      const targetFile = await resolveSafeWritePath(options.rootDir, rawPath);
      let oldText: string | null = null;
      try {
        oldText = await readFile(targetFile, "utf-8");
      } catch {
        oldText = null;
      }

      if (!allowPartial) {
        const integrity = validateWriteIntegrity(rawPath, content, oldText);
        if (!integrity.ok) {
          const draft = await saveInterruptedWriteDraft(
            options.rootDir,
            rawPath,
            content,
            integrity.reason ?? "写入内容疑似残缺",
            options.workspaceStateDir
          );
          throw new Error(
            `残缺文件保护已拦截写入 '${rawPath}': ${integrity.reason}。` +
              `原文件已保持完好，当前草稿已保存至 ${draft.draftRelPath}；请补全内容、改用 edit_file 局部修改，或在确需写入片段时设置 allowPartial=true。`
          );
        }
      }

      const writeRes = await atomicWriteTextFile(targetFile, content, {
        rootDir: options.rootDir,
        workspaceStateDir: options.workspaceStateDir,
        signal,
        createBackup: oldText !== null
      });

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

      return writeRes.backupRelPath
        ? `成功写入 ${rawPath} (${byteLen} 字节，覆写前已备份至 ${writeRes.backupRelPath})`
        : `成功写入 ${rawPath} (${byteLen} 字节)`;
    }
  };
}

export function createDirectoryTool({ rootDir }: FilesWriteOptions): ToolDefinition {
  return {
    name: "create_directory",
    description: "在工作区递归创建目录。目录已存在时保留原内容。",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false
    },
    async execute({ path }, signal) {
      if (typeof path !== "string" || !path.trim()) throw new Error("path 必须是非空字符串");
      const dir = await resolveSafeWritePath(rootDir, path);
      signal?.throwIfAborted();
      const created = await mkdir(dir, { recursive: true });
      return created ? `已创建目录 ${path}` : `目录已存在 ${path}`;
    }
  };
}

export function createTransferFileTool(
  name: "copy_file" | "move_file",
  { rootDir, onFileWritten }: FilesWriteOptions
): ToolDefinition {
  const move = name === "move_file";
  const action = move ? "移动或重命名" : "复制";
  return {
    name,
    description: `${action}工作区普通文件，自动创建父目录，不覆盖现有目标。${move ? "请先 read_file 或 file_info(sha256=true) 检查源文件，仅限同一文件系统。" : "支持二进制文件。"}`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "源文件相对路径" },
        targetPath: { type: "string", description: "目标相对路径，须包含新文件名" }
      },
      required: ["path", "targetPath"],
      additionalProperties: false
    },
    async execute({ path, targetPath }, signal) {
      if (typeof path !== "string" || !path.trim() || typeof targetPath !== "string" || !targetPath.trim()) {
        throw new Error("path 和 targetPath 必须是非空字符串");
      }
      const source = await resolveSafeExistingPath(rootDir, path);
      const target = await resolveSafeWritePath(rootDir, targetPath);
      if (!(await stat(source)).isFile()) throw new Error("仅支持普通文件");
      if (move && (await lstat(resolve(await realpath(rootDir), path))).isSymbolicLink()) {
        throw new Error("拒绝移动符号链接的真实目标");
      }
      signal?.throwIfAborted();
      await mkdir(dirname(target), { recursive: true });
      signal?.throwIfAborted();
      try {
        // rename 在部分平台会静默覆盖目标。先独占创建新名称，再移除旧名称。
        if (move) await link(source, target);
        else await copyFile(source, target, constants.COPYFILE_EXCL);
      } catch (err: unknown) {
        if (err instanceof Error && "code" in err && err.code === "EEXIST") {
          throw new Error(`目标已存在，拒绝覆盖 '${targetPath}'`);
        }
        throw err;
      }
      if (move) {
        try {
          await unlink(source);
        } catch (err: unknown) {
          throw new Error(`移动未完成，源路径和目标路径仍指向同一文件，请检查 '${path}' 与 '${targetPath}'`, { cause: err });
        }
      }
      const change = { addedLines: 0, removedLines: 0, diffLines: [`${action}: ${path} → ${targetPath}`] };
      onFileWritten?.({ ...change, path: targetPath, kind: "create" });
      if (move) onFileWritten?.({ ...change, path, kind: "delete" });
      return `已${action} ${path} → ${targetPath}`;
    }
  };
}
