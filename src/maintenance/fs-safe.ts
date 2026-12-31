/**
 * LinCode - 系统维护安全文件原语、并发锁、校验与原子回滚事务
 *
 * 零第三方运行时依赖：全部基于 Node.js >= 24 内置 fs/crypto/zlib 实现。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync
} from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isInsideRoot } from "../core/path-guard.ts";
import type { EncryptedCredentialsEnvelope } from "./types.ts";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST", "ENOTEMPTY"]);
const inProcessLocks = new Map<string, Promise<unknown>>();
const STALE_LOCK_MS = 30_000;

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 校验并规范化归档内相对路径，拦截绝对路径、盘符前缀、空字节与 `..` 越界 */
export function assertSafeArchiveRelPath(raw: string): string {
  if (typeof raw !== "string") {
    throw new Error("归档路径必须是字符串");
  }
  const trimmed = raw.trim();
  if (
    trimmed === "" ||
    trimmed.includes("\0") ||
    isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    throw new Error(`非法归档路径（禁止绝对路径或盘符前缀）: '${raw}'`);
  }
  const slash = trimmed.replace(/\\/g, "/");
  const segments = slash.split("/");
  if (segments.some((s) => s === "..")) {
    throw new Error(`非法归档路径（禁止包含 '..'）: '${raw}'`);
  }
  const norm = posix.normalize(slash).replace(/^\.\//, "");
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) {
    throw new Error(`非法归档路径: '${raw}'`);
  }
  return norm;
}

/** 校验目标路径严格位于 rootDir 内部（包含真实路径符号链接逃逸检查） */
export async function assertContainedTargetPath(rootDir: string, relPath: string): Promise<string> {
  const safeRel = assertSafeArchiveRelPath(relPath);
  const absRoot = resolve(rootDir);
  const candidate = resolve(absRoot, safeRel);
  if (!isInsideRoot(absRoot, candidate)) {
    throw new Error(`路径越界拒绝: '${relPath}' 不在根目录内`);
  }
  const realRoot = existsSync(absRoot) ? await realpath(absRoot) : absRoot;
  // 自底向上找到最近已存在的祖先目录，校验其真实路径不逃逸出 realRoot
  let probe = candidate;
  while (true) {
    try {
      const lst = await lstat(probe);
      if (lst.isSymbolicLink()) {
        throw new Error(`安全拒绝: 路径 '${relPath}' 经过符号链接，禁止维护写入`);
      }
      const realProbe = await realpath(probe);
      if (!isInsideRoot(realRoot, realProbe)) {
        throw new Error(`路径符号链接越界拒绝: '${relPath}'`);
      }
      break;
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
        continue;
      }
      throw err;
    }
  }
  return candidate;
}

/** 原子写入（Windows EPERM/EBUSY 瞬时锁重试 + 直接覆写降级） */
export async function atomicWriteBuffer(targetPath: string, data: Buffer | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  await writeFile(tmp, buf);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tmp, targetPath);
      return;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "";
      if (RETRYABLE_RENAME_CODES.has(code) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      await writeFile(targetPath, buf);
      await rm(tmp, { force: true }).catch(() => undefined);
      return;
    }
  }
}

/** 进程内 + 跨进程文件互斥锁，防止并发备份/恢复/修复写坏状态 */
export async function withMaintenanceLock<T>(lockFilePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(lockFilePath);
  const previous = inProcessLocks.get(key) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const gate = new Promise<void>((resolveGate) => {
    releaseInProcess = resolveGate;
  });
  const tail = previous.then(() => gate);
  inProcessLocks.set(key, tail);
  await previous;

  let lockHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await mkdir(dirname(key), { recursive: true });
    const deadline = Date.now() + 10_000;
    while (true) {
      try {
        lockHandle = await open(key, "wx");
        await lockHandle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
        break;
      } catch (err: unknown) {
        const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "";
        if (code !== "EEXIST") throw err;
        try {
          const st = await stat(key);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            await rm(key, { force: true }).catch(() => undefined);
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`维护锁获取超时（另一维护操作正在进行中）: ${key}`);
        }
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    return await fn();
  } finally {
    if (lockHandle) {
      await lockHandle.close().catch(() => undefined);
      await rm(key, { force: true }).catch(() => undefined);
    }
    releaseInProcess();
    if (inProcessLocks.get(key) === tail) {
      inProcessLocks.delete(key);
    }
  }
}

/** 处理重名文件冲突：foo.json -> foo.restored-1.json */
export function resolveConflictRenamePath(targetPath: string): string {
  const dir = dirname(targetPath);
  const ext = extname(targetPath);
  const stem = basename(targetPath, ext);
  for (let i = 1; i < 10_000; i += 1) {
    const candidate = join(dir, `${stem}.restored-${i}${ext}`);
    if (!existsSync(candidate)) {
      return candidate;
    }
  }
  return join(dir, `${stem}.restored-${randomUUID().slice(0, 8)}${ext}`);
}

/** 安全递归列出目录内的普通文件（跳过符号链接，防止逃逸出边界） */
export async function listRegularFilesSafe(
  rootDir: string,
  dirPath: string
): Promise<{ absPath: string; relPath: string; sizeBytes: number; mtimeMs: number }[]> {
  const results: { absPath: string; relPath: string; sizeBytes: number; mtimeMs: number }[] = [];
  if (!existsSync(dirPath)) return results;
  const realRoot = await realpath(resolve(rootDir));

  const walk = async (current: string): Promise<void> => {
    let lst;
    try {
      lst = await lstat(current);
    } catch {
      return;
    }
    if (lst.isSymbolicLink()) return;
    const realCurrent = await realpath(current);
    if (!isInsideRoot(realRoot, realCurrent)) return;

    if (lst.isFile()) {
      const rel = relative(realRoot, realCurrent).replace(/\\/g, "/");
      results.push({ absPath: realCurrent, relPath: rel, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
      return;
    }
    if (!lst.isDirectory()) return;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      await walk(join(current, entry.name));
    }
  };

  await walk(dirPath);
  return results;
}

/**
 * 内存快照回滚事务：
 * 在修改或删除任何文件前记录原状态，操作中途失败时可完整回滚，避免半恢复状态。
 */
export class SnapshotTransaction {
  private readonly backups = new Map<string, { existed: boolean; content?: Buffer | undefined }>();

  async capture(targetPath: string): Promise<void> {
    const abs = resolve(targetPath);
    if (this.backups.has(abs)) return;
    try {
      const content = await readFile(abs);
      this.backups.set(abs, { existed: true, content });
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
        this.backups.set(abs, { existed: false });
        return;
      }
      throw err;
    }
  }

  async write(targetPath: string, data: Buffer | string): Promise<void> {
    await this.capture(targetPath);
    await atomicWriteBuffer(targetPath, data);
  }

  async remove(targetPath: string): Promise<void> {
    await this.capture(targetPath);
    await rm(targetPath, { force: true });
  }

  async rollback(): Promise<void> {
    const entries = [...this.backups.entries()].reverse();
    for (const [abs, snap] of entries) {
      try {
        if (snap.existed && snap.content !== undefined) {
          await atomicWriteBuffer(abs, snap.content);
        } else {
          await rm(abs, { force: true });
        }
      } catch {
        // 尽力恢复其余文件
      }
    }
  }
}

/** 使用 Node 内置 scrypt + AES-256-GCM 加密敏感凭据（零外部依赖） */
export function encryptCredentialsPayload(
  plaintext: Buffer,
  passphrase: string
): EncryptedCredentialsEnvelope {
  if (passphrase.trim().length < 8) {
    throw new Error("凭据加密口令长度不得少于 8 个字符");
  }
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    saltHex: salt.toString("hex"),
    ivHex: iv.toString("hex"),
    authTagHex: authTag.toString("hex"),
    ciphertextBase64: encrypted.toString("base64"),
    sha256: sha256Hex(plaintext)
  };
}

/** 解密并校验敏感凭据信封；口令错误或密文损坏直接抛错 */
export function decryptCredentialsPayload(
  envelope: EncryptedCredentialsEnvelope,
  passphrase: string
): Buffer {
  if (!passphrase) {
    throw new Error("恢复加密凭据需要提供口令");
  }
  const salt = Buffer.from(envelope.saltHex, "hex");
  const iv = Buffer.from(envelope.ivHex, "hex");
  const authTag = Buffer.from(envelope.authTagHex, "hex");
  const ciphertext = Buffer.from(envelope.ciphertextBase64, "base64");
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("凭据解密失败：口令错误或加密数据已损坏");
  }
  if (sha256Hex(plaintext) !== envelope.sha256) {
    throw new Error("凭据完整性校验失败");
  }
  return plaintext;
}
