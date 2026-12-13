/**
 * LinCode - 文件读取观察记录 (file-observation)
 *
 * 「先读后改」保护：覆盖、编辑或删除已有文件之前，模型必须先读取过该文件；
 * 如果文件在读取之后被外部改动，则拒绝本次修改并提示重新读取。
 * 观察记录只保存在内存中，切换或清空会话后失效。
 */

import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/shared/path-guard.ts";

/** 超过该体积的文件只按大小与修改时间比对，不计算内容摘要 */
const HASH_LIMIT_BYTES = 8 * 1024 * 1024;

export type FileObservationCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function normalizeKey(absolutePath: string): string {
  return process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
}

async function fingerprint(absolutePath: string): Promise<string> {
  const info = await stat(absolutePath);
  if (info.size > HASH_LIMIT_BYTES) {
    return `stat:${info.size}:${info.mtimeMs}`;
  }
  return `sha1:${createHash("sha1").update(await readFile(absolutePath)).digest("hex")}`;
}

export class FileObservationTracker {
  private readonly observed = new Map<string, string>();

  /** 按「已存在路径」解析并记录一次成功读取 */
  async recordRead(rootDir: string, rawPath: string): Promise<void> {
    try {
      const target = await resolveSafeExistingPath(rootDir, rawPath);
      if ((await stat(target)).isFile()) {
        this.observed.set(normalizeKey(target), await fingerprint(target));
      }
    } catch {
      // 读取失败时由工具自身报告错误，这里不记录
    }
  }

  /** 按「可写入路径」解析并记录一次成功写入后的状态（文件可能刚被创建） */
  async recordWrite(rootDir: string, rawPath: string): Promise<void> {
    try {
      const target = await resolveSafeWritePath(rootDir, rawPath);
      if ((await stat(target)).isFile()) {
        this.observed.set(normalizeKey(target), await fingerprint(target));
      }
    } catch {
      // 写入后文件不存在或不可读时无需记录
    }
  }

  clear(): void {
    this.observed.clear();
  }

  /**
   * 检查目标路径是否允许被修改：新文件可直接创建；已有文件必须先读取且读取后未被改动。
   */
  async check(rootDir: string, rawPath: string): Promise<FileObservationCheck> {
    let target: string;
    try {
      target = await resolveSafeWritePath(rootDir, rawPath);
    } catch {
      // 路径本身不合法时交给工具与路径守卫报告具体原因
      return { ok: true };
    }
    let info;
    try {
      info = await stat(target);
    } catch {
      return { ok: true };
    }
    if (!info.isFile()) {
      return { ok: true };
    }
    const recorded = this.observed.get(normalizeKey(target));
    if (recorded === undefined) {
      return {
        ok: false,
        reason:
          `策略拒绝: 修改已有文件 '${rawPath}' 之前必须先用 read_file 读取它的当前内容，` +
          "以避免覆盖不了解的代码。请先读取该文件，再重新执行本次修改。"
      };
    }
    let current: string;
    try {
      current = await fingerprint(target);
    } catch {
      return { ok: true };
    }
    if (current !== recorded) {
      return {
        ok: false,
        reason:
          `策略拒绝: 文件 '${rawPath}' 在上次读取之后已被改动，继续修改可能覆盖这些改动。` +
          "请先用 read_file 重新读取该文件，再基于最新内容修改。"
      };
    }
    return { ok: true };
  }
}
