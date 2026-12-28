/**
 * LinCode - 回合级文件快照与 /undo /redo 管理器
 *
 * 设计特点：
 * - 纯 Node.js 内存快照，不触碰也不污染用户 Git 仓库的暂存区/提交历史，非 Git 目录同样可用；
 * - 在文件修改类工具执行前（`agent:tool:start`）捕获目标文件的原始字节（或“此前不存在”标记）；
 * - 回合结束时（`agent:turn:end`）比对实际变化并压入 undo 栈，支持 `/undo` 一键回滚与 `/redo` 重做；
 * - 所有读写均经 `resolveSafeWritePath` 路径守卫校验，限制单文件体积（默认 5 MiB）与最大历史深度。
 */

import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";
import { resolveSafeWritePath } from "../core/path-guard.ts";
import { extractPatchPaths } from "../tools/apply-patch.ts";

export interface FileSnapshotState {
  readonly path: string;
  /** `null` 表示该文件此前不存在 */
  readonly before: Buffer | null;
  /** `null` 表示回合结束后该文件不存在（被删除） */
  readonly after: Buffer | null;
}

export interface TurnSnapshotEntry {
  readonly id: number;
  readonly timestamp: string;
  readonly promptPreview: string;
  readonly files: readonly FileSnapshotState[];
  readonly messageCountBefore: number;
  readonly messagesAfter: readonly ChatMessage[];
}

export interface TurnSnapshotApplyResult {
  readonly entry: TurnSnapshotEntry;
  readonly restoredFiles: readonly string[];
  readonly deletedFiles: readonly string[];
  readonly skippedFiles: readonly string[];
}

export interface TurnSnapshotManagerOptions {
  readonly workspaceDir: string;
  readonly maxSnapshots?: number | undefined;
  readonly maxFileBytes?: number | undefined;
}

const DEFAULT_MAX_SNAPSHOTS = 30;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

function normalizeRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function buffersEqual(a: Buffer | null, b: Buffer | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.equals(b);
}

/**
 * 从工具原始参数 JSON 中提取可能被修改的文件路径列表。
 */
export function extractMutatedPathsFromToolArgs(toolName: string, rawArguments: string): string[] {
  const mutatingTools = new Set([
    "apply_patch",
    "write_file",
    "edit_file",
    "delete_path",
    "delete_file",
    "create_directory",
    "copy_file",
    "move_file",
    "export_document",
    "convert_document",
    "Write",
    "Edit",
    "write",
    "edit",
    "document_write",
    "document_create",
    "write_document",
    "create_document"
  ]);
  if (!mutatingTools.has(toolName)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const obj = parsed as Record<string, unknown>;
  if (toolName === "apply_patch" && typeof obj["patch"] === "string") {
    return extractPatchPaths(obj["patch"]);
  }
  const paths: string[] = [];
  for (const key of ["path", "file_path", "filePath", "sourcePath", "targetPath", "outputPath"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") {
      paths.push(normalizeRelPath(val));
    }
  }
  if (Array.isArray(obj["items"])) {
    for (const item of obj["items"]) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        for (const k of ["path", "targetPath"]) {
          const val = rec[k];
          if (typeof val === "string" && val.trim() !== "") {
            paths.push(normalizeRelPath(val));
          }
        }
      }
    }
  }
  if (Array.isArray(obj["paths"])) {
    for (const item of obj["paths"]) {
      if (typeof item === "string" && item.trim() !== "") {
        paths.push(normalizeRelPath(item));
      }
    }
  }
  return [...new Set(paths)];
}

export class TurnSnapshotManager {
  private readonly workspaceDir: string;
  private readonly maxSnapshots: number;
  private readonly maxFileBytes: number;
  private readonly undoStack: TurnSnapshotEntry[] = [];
  private readonly redoStack: TurnSnapshotEntry[] = [];
  private nextId = 1;

  private activeTurn:
    | {
        promptPreview: string;
        messageCountBefore: number;
        capturedBefore: Map<string, Buffer | null>;
      }
    | undefined;

  constructor(options: TurnSnapshotManagerOptions) {
    this.workspaceDir = options.workspaceDir;
    this.maxSnapshots = options.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS;
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  }

  private async readFileState(relPath: string): Promise<Buffer | null | "skip"> {
    try {
      const absPath = await resolveSafeWritePath(this.workspaceDir, relPath);
      const st = await stat(absPath);
      if (!st.isFile()) {
        return "skip";
      }
      if (st.size > this.maxFileBytes) {
        return "skip";
      }
      return await readFile(absPath);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") {
        return null;
      }
      return "skip";
    }
  }

  private async writeFileState(
    relPath: string,
    target: Buffer | null
  ): Promise<"restored" | "deleted" | "skipped"> {
    try {
      const absPath = await resolveSafeWritePath(this.workspaceDir, relPath);
      if (target === null) {
        try {
          await unlink(absPath);
          return "deleted";
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          return code === "ENOENT" ? "deleted" : "skipped";
        }
      }
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, target);
      return "restored";
    } catch {
      return "skipped";
    }
  }

  beginTurn(userPrompt: string, messageCountBefore: number): void {
    const cleaned = userPrompt.replace(/\s+/g, " ").trim();
    const promptPreview = cleaned.length > 60 ? `${cleaned.slice(0, 57)}...` : cleaned || "(空消息)";
    this.activeTurn = {
      promptPreview,
      messageCountBefore: Math.max(0, messageCountBefore),
      capturedBefore: new Map()
    };
  }

  async captureFileBefore(relPath: string): Promise<void> {
    if (!this.activeTurn) {
      return;
    }
    const norm = normalizeRelPath(relPath);
    if (!norm || this.activeTurn.capturedBefore.has(norm)) {
      return;
    }
    const state = await this.readFileState(norm);
    if (state === "skip") {
      return;
    }
    this.activeTurn.capturedBefore.set(norm, state);
  }

  async commitTurn(messagesAfter: readonly ChatMessage[]): Promise<TurnSnapshotEntry | undefined> {
    const turn = this.activeTurn;
    this.activeTurn = undefined;
    if (!turn) {
      return undefined;
    }

    const changedFiles: FileSnapshotState[] = [];
    for (const [relPath, before] of turn.capturedBefore.entries()) {
      const after = await this.readFileState(relPath);
      if (after === "skip") {
        continue;
      }
      if (!buffersEqual(before, after)) {
        changedFiles.push({ path: relPath, before, after });
      }
    }

    const hasMessageChange = messagesAfter.length > turn.messageCountBefore;
    if (changedFiles.length === 0 && !hasMessageChange) {
      return undefined;
    }

    const entry: TurnSnapshotEntry = {
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      promptPreview: turn.promptPreview,
      files: changedFiles,
      messageCountBefore: turn.messageCountBefore,
      messagesAfter: messagesAfter.map((m) => ({ ...m }))
    };

    this.undoStack.push(entry);
    if (this.undoStack.length > this.maxSnapshots) {
      this.undoStack.shift();
    }
    // 新回合产生变更后清空 redo 栈
    this.redoStack.length = 0;
    return entry;
  }

  async undo(): Promise<TurnSnapshotApplyResult | undefined> {
    const entry = this.undoStack.pop();
    if (!entry) {
      return undefined;
    }
    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    const skippedFiles: string[] = [];

    for (const file of entry.files) {
      const res = await this.writeFileState(file.path, file.before);
      if (res === "restored") restoredFiles.push(file.path);
      else if (res === "deleted") deletedFiles.push(file.path);
      else skippedFiles.push(file.path);
    }

    this.redoStack.push(entry);
    return { entry, restoredFiles, deletedFiles, skippedFiles };
  }

  async redo(): Promise<TurnSnapshotApplyResult | undefined> {
    const entry = this.redoStack.pop();
    if (!entry) {
      return undefined;
    }
    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    const skippedFiles: string[] = [];

    for (const file of entry.files) {
      const res = await this.writeFileState(file.path, file.after);
      if (res === "restored") restoredFiles.push(file.path);
      else if (res === "deleted") deletedFiles.push(file.path);
      else skippedFiles.push(file.path);
    }

    this.undoStack.push(entry);
    return { entry, restoredFiles, deletedFiles, skippedFiles };
  }

  listUndo(): readonly TurnSnapshotEntry[] {
    return [...this.undoStack];
  }

  listRedo(): readonly TurnSnapshotEntry[] {
    return [...this.redoStack];
  }

  clear(): void {
    this.activeTurn = undefined;
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}
