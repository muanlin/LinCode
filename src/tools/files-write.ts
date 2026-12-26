/**
 * LinCode - 工作区文件写入与管理工具
 *
 * 必须配合策略审批使用；write_file 只写入受限大小的 UTF-8 文本，复制和移动保留原始字节。
 */

import { dirname, join } from "node:path";
import { constants, copyFile, link, mkdir, readFile, rmdir, unlink } from "node:fs/promises";
import type { FileChangeDiffRecord, LspDiagnosticsService } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import {
  atomicWriteTextFile,
  saveInterruptedWriteDraft,
  validateWriteIntegrity
} from "./atomic-write.ts";
import { countDiffStats, formatUnifiedDiff } from "./diff.ts";
import { inspectPath, planFiles } from "./file-operations.ts";
import { formatPostEditDiagnostics, type PostEditDiagnosticsMode } from "./post-edit-diagnostics.ts";
import { resolveSafeWritePath } from "../core/path-guard.ts";

export interface FilesWriteOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  maxWriteBytes?: number | undefined;
  lspDiagnostics?: LspDiagnosticsService | undefined;
  postEditDiagnostics?: PostEditDiagnosticsMode | undefined;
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

      const diagSuffix = await formatPostEditDiagnostics(rawPath, options.lspDiagnostics, {
        mode: options.postEditDiagnostics,
        signal
      });
      return (writeRes.backupRelPath
        ? `成功写入 ${rawPath} (${byteLen} 字节，覆写前已备份至 ${writeRes.backupRelPath})`
        : `成功写入 ${rawPath} (${byteLen} 字节)`) + diagSuffix;
    }
  };
}

export function createDirectoryTool(options: FilesWriteOptions): ToolDefinition {
  return {
    name: "create_directory",
    description: "在工作区递归创建目录，保留已有目录内容。单项用 path，批量用 paths，两者不能混用。",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, paths: { type: "array", items: { type: "string" }, minItems: 1 } },
      additionalProperties: false
    },
    async execute(args, signal) {
      const { root, requests } = await planFiles("create_directory", args, options, signal);
      const results: string[] = [];
      for (const { path } of requests) {
        try {
          signal?.throwIfAborted();
          await inspectPath(root, path);
          const created = await mkdir(join(root, path), { recursive: true });
          results.push(created ? `已创建目录 ${path}` : `目录已存在 ${path}`);
        } catch (err: unknown) {
          throw new Error(`${results.join("；")} 创建目录 ${path} 失败: ${String(err)}`, { cause: err });
        }
      }
      return results.join("；");
    }
  };
}

const pairFields = {
  path: { type: "string", description: "源文件或目录的相对路径" },
  targetPath: { type: "string", description: "目标相对路径，须包含新文件或目录名" }
};

export function createTransferFileTool(name: "copy_file" | "move_file", options: FilesWriteOptions): ToolDefinition {
  const move = name === "move_file";
  const action = move ? "移动或重命名" : "复制";
  return {
    name,
    description: `${action}工作区文件或整个目录（含二进制和空目录）。单项用 path 和 targetPath，批量用 items，不能混用。自动创建父目录，不覆盖目标，不跟随链接。${move ? "请先对每个源文件 read_file 或 file_info(sha256=true)，仅限同一文件系统。" : ""}`,
    parameters: {
      type: "object",
      properties: {
        ...pairFields,
        items: {
          type: "array", minItems: 1,
          items: { type: "object", properties: pairFields, required: ["path", "targetPath"], additionalProperties: false }
        }
      },
      additionalProperties: false
    },
    async execute(args, signal) {
      const { root, scope, entries, requests } = await planFiles(name, args, options, signal);
      const heads = new Set(requests.map((pair) => pair.targetPath));
      let created = 0;
      let removed = 0;
      let current = "";
      function record(path: string, targetPath: string, kind: "create" | "delete") {
        options.onFileWritten?.({
          path: kind === "create" ? targetPath : path, kind, addedLines: 0, removedLines: 0,
          diffLines: [`${action}: ${path} → ${targetPath}`]
        });
      }
      try {
        // 所有目标独占创建完毕后才移除源名称。只移除清单中的项，不递归删除运行期间新增的文件。
        for (const { path, targetPath, directory, identity } of entries) {
          current = targetPath;
          signal?.throwIfAborted();
          const target = join(root, targetPath);
          if (await inspectPath(root, targetPath)) throw new Error(`目标已存在，拒绝覆盖 '${targetPath}'`);
          if (heads.has(targetPath)) await mkdir(dirname(target), { recursive: true });
          const source = await inspectPath(root, path);
          if (!source || source.dev + ":" + source.ino !== identity) throw new Error(`源已被替换: ${path}`);
          if (directory) await mkdir(target);
          else if (move) await link(join(root, path), target);
          else await copyFile(join(root, path), target, constants.COPYFILE_EXCL);
          created++;
          if (!directory) record(path, targetPath, "create");
        }
        if (move) {
          for (const { path, targetPath, directory, identity } of entries.reverse()) {
            current = path;
            signal?.throwIfAborted();
            const source = await inspectPath(root, path);
            const target = await inspectPath(root, targetPath);
            if (!source || !target || source.dev + ":" + source.ino !== identity ||
                (directory ? !target.isDirectory() : target.dev + ":" + target.ino !== identity)) {
              throw new Error("移动期间源文件或目标已被替换");
            }
            if (directory) await rmdir(join(root, path));
            else await unlink(join(root, path));
            removed++;
            if (!directory) record(path, targetPath, "delete");
          }
        }
      } catch (err: unknown) {
        const detail = move ? `，已移除 ${removed} 个源项，未移除的文件可能与目标共享硬链接` : "";
        throw new Error(`${action}在 '${current}' 中止，已创建 ${created}/${entries.length} 项${detail}：${String(err)}`, { cause: err });
      }
      return `已${action} ${scope}`;
    }
  };
}
