/**
 * LinCode - 多文件统一补丁工具 (apply_patch)
 *
 * 参考 Codex CLI `apply_patch` 语法与 OpenCode 多级上下文模糊匹配策略：
 * - 单次原子应用 Add / Update(+Move) / Delete 多文件补丁；
 * - 三级行匹配：精确 -> trimEnd() -> trim()（缩进容错）；
 * - 全部路径校验与全部 hunk 内存预检通过后才落盘，任一失败零副作用中止。
 */

import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ToolDefinition } from "../contracts/tool.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/path-guard.ts";

export interface ApplyPatchOptions {
  readonly rootDir: string;
  readonly onFilePatched?: ((change: {
    path: string;
    operation: "create" | "modify" | "delete";
    summary?: string | undefined;
  }) => void) | undefined;
}

interface PatchHunk {
  readonly header?: string | undefined;
  readonly lines: readonly string[];
}

export type PatchOperation =
  | { readonly kind: "add"; readonly path: string; readonly lines: readonly string[] }
  | { readonly kind: "delete"; readonly path: string }
  | {
      readonly kind: "update";
      readonly path: string;
      readonly moveTo?: string | undefined;
      readonly hunks: readonly PatchHunk[];
    };

export function extractPatchPaths(patchText: string): string[] {
  const out = new Set<string>();
  for (const raw of patchText.split(/\r?\n/)) {
    const m = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/.exec(raw.trim());
    if (m?.[1]) out.add(m[1].replace(/\\/g, "/").replace(/^\.\//, ""));
  }
  return [...out];
}

export function parseApplyPatch(patchText: string): PatchOperation[] {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() === "*** Begin Patch");
  const end = lines.findIndex((l) => l.trim() === "*** End Patch");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("无效补丁：缺少 *** Begin Patch / *** End Patch 边界");
  }
  const ops: PatchOperation[] = [];
  let i = start + 1;
  while (i < end) {
    const line = lines[i]!;
    if (line.startsWith("*** Add File:")) {
      const path = line.slice("*** Add File:".length).trim();
      if (!path) throw new Error("Add File 缺少路径");
      i += 1;
      const body: string[] = [];
      while (i < end && !lines[i]!.startsWith("*** ")) {
        if (lines[i]!.startsWith("+")) body.push(lines[i]!.slice(1));
        i += 1;
      }
      ops.push({ kind: "add", path, lines: body });
      continue;
    }
    if (line.startsWith("*** Delete File:")) {
      const path = line.slice("*** Delete File:".length).trim();
      if (!path) throw new Error("Delete File 缺少路径");
      ops.push({ kind: "delete", path });
      i += 1;
      continue;
    }
    if (line.startsWith("*** Update File:")) {
      const path = line.slice("*** Update File:".length).trim();
      if (!path) throw new Error("Update File 缺少路径");
      i += 1;
      let moveTo: string | undefined;
      if (i < end && lines[i]!.startsWith("*** Move to:")) {
        moveTo = lines[i]!.slice("*** Move to:".length).trim();
        i += 1;
      }
      const hunks: PatchHunk[] = [];
      while (i < end && !lines[i]!.startsWith("*** ")) {
        let header: string | undefined;
        if (lines[i]!.startsWith("@@")) {
          header = lines[i]!.slice(2).trim() || undefined;
          i += 1;
        }
        const hunkLines: string[] = [];
        while (i < end && !lines[i]!.startsWith("*** ") && !lines[i]!.startsWith("@@")) {
          const hl = lines[i]!;
          if (hl.startsWith(" ") || hl.startsWith("-") || hl.startsWith("+")) {
            hunkLines.push(hl);
          }
          i += 1;
        }
        if (hunkLines.length > 0) hunks.push({ header, lines: hunkLines });
      }
      ops.push({ kind: "update", path, moveTo, hunks });
      continue;
    }
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    throw new Error(`无法识别的补丁指令: ${line}`);
  }
  if (ops.length === 0) throw new Error("补丁不包含任何文件操作");
  return ops;
}

function findSequence(
  haystack: readonly string[],
  needle: readonly string[],
  fromIndex: number
): number {
  if (needle.length === 0) return fromIndex;
  const matchers: readonly ((a: string, b: string) => boolean)[] = [
    (a, b) => a === b,
    (a, b) => a.trimEnd() === b.trimEnd(),
    (a, b) => a.trim() === b.trim()
  ];
  for (const eq of matchers) {
    for (let pos = fromIndex; pos <= haystack.length - needle.length; pos += 1) {
      let ok = true;
      for (let k = 0; k < needle.length; k += 1) {
        if (!eq(haystack[pos + k]!, needle[k]!)) {
          ok = false;
          break;
        }
      }
      if (ok) return pos;
    }
  }
  return -1;
}

function applyHunksToText(content: string, hunks: readonly PatchHunk[], filePath: string): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = content.endsWith("\n");
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  if (hadTrailingNewline && lines[lines.length - 1] === "") lines.pop();

  let cursor = 0;
  for (const hunk of hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const hl of hunk.lines) {
      const tag = hl[0];
      const text = hl.slice(1);
      if (tag === " ") {
        oldLines.push(text);
        newLines.push(text);
      } else if (tag === "-") {
        oldLines.push(text);
      } else if (tag === "+") {
        newLines.push(text);
      }
    }
    const idx = findSequence(lines, oldLines, cursor);
    if (idx === -1) {
      throw new Error(`补丁匹配失败 (${filePath}${hunk.header ? ` @@ ${hunk.header}` : ""})：未找到目标上下文`);
    }
    lines.splice(idx, oldLines.length, ...newLines);
    cursor = idx + newLines.length;
  }
  const joined = lines.join(eol);
  return hadTrailingNewline ? `${joined}${eol}` : joined;
}

export function createApplyPatchTool(options: ApplyPatchOptions): ToolDefinition {
  return {
    name: "apply_patch",
    description:
      "按 Codex 风格补丁语法（*** Begin Patch / *** Add File / *** Update File / *** Move to / *** Delete File / *** End Patch）原子应用多文件改动，支持缩进容错上下文匹配。",
    parameters: {
      type: "object",
      properties: {
        patch: {
          type: "string",
          description: "完整补丁文本，以 *** Begin Patch 开头、*** End Patch 结尾"
        }
      },
      required: ["patch"],
      additionalProperties: false
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      const rawPatch = args["patch"];
      if (typeof rawPatch !== "string" || rawPatch.trim() === "") {
        throw new Error("参数校验失败: patch 必须是非空字符串");
      }
      const ops = parseApplyPatch(rawPatch);

      // 阶段 1：全量路径校验与内存预应用（原子预检）
      const staged: Array<
        | { kind: "write"; relPath: string; absPath: string; content: string; op: "create" | "modify"; deleteOld?: string | undefined }
        | { kind: "delete"; relPath: string; absPath: string }
      > = [];

      for (const op of ops) {
        if (op.kind === "add") {
          const absPath = await resolveSafeWritePath(options.rootDir, op.path);
          const content = op.lines.length > 0 ? `${op.lines.join("\n")}\n` : "";
          staged.push({ kind: "write", relPath: op.path, absPath, content, op: "create" });
        } else if (op.kind === "delete") {
          const absPath = await resolveSafeExistingPath(options.rootDir, op.path);
          staged.push({ kind: "delete", relPath: op.path, absPath });
        } else {
          const srcAbs = await resolveSafeExistingPath(options.rootDir, op.path);
          const original = await readFile(srcAbs, "utf-8");
          const updated = applyHunksToText(original, op.hunks, op.path);
          if (op.moveTo && op.moveTo !== op.path) {
            const destAbs = await resolveSafeWritePath(options.rootDir, op.moveTo);
            staged.push({ kind: "write", relPath: op.moveTo, absPath: destAbs, content: updated, op: "modify", deleteOld: srcAbs });
          } else {
            staged.push({ kind: "write", relPath: op.path, absPath: srcAbs, content: updated, op: "modify" });
          }
        }
      }

      // 阶段 2：落盘执行
      const summary: string[] = [];
      for (const item of staged) {
        if (item.kind === "delete") {
          await unlink(item.absPath);
          options.onFilePatched?.({ path: item.relPath, operation: "delete", summary: "apply_patch 删除" });
          summary.push(`D ${item.relPath}`);
        } else {
          await mkdir(dirname(item.absPath), { recursive: true });
          await writeFile(item.absPath, item.content, "utf-8");
          if (item.deleteOld) await unlink(item.deleteOld);
          options.onFilePatched?.({ path: item.relPath, operation: item.op, summary: item.deleteOld ? "apply_patch 移动并修改" : "apply_patch" });
          summary.push(`${item.op === "create" ? "A" : item.deleteOld ? "R" : "M"} ${item.relPath}`);
        }
      }
      return `已应用补丁（${summary.length} 个文件）：\n${summary.join("\n")}`;
    }
  };
}
