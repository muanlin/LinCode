import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { UpdateError } from "./policy.ts";

export const UPDATE_LOCK_REL_PATH = ".lincode/update.lock";

export interface UpdateLockMetadata {
  readonly pid: number;
  readonly startedAt: number;
  readonly operation: string;
  readonly owner?: string | undefined;
}

export interface UpdateLockOptions {
  readonly waitTimeoutMs?: number | undefined;
  /** @deprecated A live owner keeps the lock regardless of its age. */
  readonly staleAfterMs?: number | undefined;
  readonly pollIntervalMs?: number | undefined;
}

function databasePath(projectRoot: string): string {
  const root = resolve(projectRoot).replaceAll("\\", "/");
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const installed = key.indexOf("/node_modules/");
  if (installed < 0) {
    return resolve(root, ".lincode", "update-lock.sqlite");
  }
  // Package managers may replace the package directory while the updater is running.
  const digest = createHash("sha256").update(key).digest("hex");
  return resolve(root.slice(0, installed + 1), ".lincode", `update-lock-${digest}.sqlite`);
}

async function readMetadata(path: string): Promise<UpdateLockMetadata | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, "utf-8")) as Partial<UpdateLockMetadata> | null;
    if (raw && typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0 &&
        typeof raw.startedAt === "number" && typeof raw.operation === "string") {
      return {
        pid: raw.pid,
        startedAt: raw.startedAt,
        operation: raw.operation,
        owner: typeof raw.owner === "string" ? raw.owner : undefined
      };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return undefined;
}

function ownerHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** SQLite holds the OS file lock until its connection closes, including after a process crash. */
export async function withUpdateLock<T>(
  projectRoot: string,
  operation: string,
  fn: () => Promise<T>,
  options: UpdateLockOptions = {}
): Promise<T> {
  const lockPath = resolve(projectRoot, UPDATE_LOCK_REL_PATH);
  const dbPath = databasePath(projectRoot);
  const deadline = Date.now() + Math.max(0, options.waitTimeoutMs ?? 15_000);
  const pollInterval = Math.max(20, options.pollIntervalMs ?? 120);
  const { DatabaseSync } = await import("node:sqlite");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const owner = randomUUID();
  const temporaryMarker = `${lockPath}.${owner}`;
  let acquired = false;
  let published = false;

  const wait = async (): Promise<void> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const current = await readMetadata(lockPath);
      const description = current ? `PID ${current.pid} (${current.operation})` : "另一 LinCode 进程";
      throw new UpdateError({
        title: "已有另一更新任务正在运行",
        detail: `等待更新锁超时：${description} 正持有更新锁，或旧版更新状态无法验证。`,
        retry: "请在持锁进程退出后重试。如遗留旧版锁标记，请先确认所记录的进程已经退出。"
      });
    }
    await delay(Math.min(remaining, pollInterval));
  };

  try {
    db.exec("PRAGMA busy_timeout = 0");
    while (!acquired) {
      try {
        db.exec("BEGIN IMMEDIATE");
        acquired = true;
      } catch (error) {
        // SQLITE_BUSY: Another connection holds the reserved lock.
        if ((error as { errcode?: number }).errcode !== 5) {
          throw error;
        }
        await wait();
      }
    }

    // Serialize legacy marker recovery under the database lock. A live or unverified
    // legacy owner is allowed to finish before this updater touches the installation.
    await mkdir(dirname(lockPath), { recursive: true });
    const metadata: UpdateLockMetadata = { pid: process.pid, startedAt: Date.now(), operation, owner };
    await writeFile(temporaryMarker, JSON.stringify(metadata), { flag: "wx" });
    while (!published) {
      try {
        await link(temporaryMarker, lockPath);
        published = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error;
        }
        const current = await readMetadata(lockPath);
        if (current && (current.owner || ownerHasExited(current.pid))) {
          await rm(lockPath, { force: true });
        } else {
          await wait();
        }
      }
    }
    await rm(temporaryMarker, { force: true });
    return await fn();
  } finally {
    try {
      if (acquired) {
        await rm(temporaryMarker, { force: true }).catch(() => {});
      }
      if (published && (await readMetadata(lockPath))?.owner === owner) {
        await rm(lockPath, { force: true });
      }
    } finally {
      db.close();
    }
  }
}
