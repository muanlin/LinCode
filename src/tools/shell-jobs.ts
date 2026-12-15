/**
 * LinCode - 后台命令任务登记表 (shell-jobs)
 *
 * 管理转为后台运行的命令：记录状态、支持等待与查询输出，并在进程结束后把完整输出写入日志文件。
 * 任务只保存在当前进程内，LinCode 退出后未完成任务会被终止。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxBackgroundJob, SandboxExecResult } from "../contracts/services.ts";
import { BackgroundJobTerminatedError } from "./sandbox-local.ts";

export type ShellJobStatus = "running" | "completed" | "failed" | "terminated";

export interface ShellJob {
  readonly id: string;
  readonly command: string;
  readonly startedAt: number;
  readonly status: ShellJobStatus;
  readonly exitCode?: number | undefined;
  readonly error?: string | undefined;
  /** 进程结束后完整输出（stdout 与 stderr）写入的日志文件 */
  readonly logPath?: string | undefined;
  /** 读取目前捕获到的输出 */
  readOutput(): { stdout: string; stderr: string };
  /** 进程结束后兑现为任务自身（无论成功、失败或被终止） */
  readonly finished: Promise<ShellJob>;
}

export interface ShellJobRegistryOptions {
  /** 同时存在的后台任务上限 */
  maxJobs: number;
  /** 任务结束后写入日志文件的目录；不提供则只保留在内存中 */
  logDir?: string | undefined;
}

type MutableShellJob = {
  -readonly [K in keyof ShellJob]: ShellJob[K];
};

export class ShellJobRegistry {
  private readonly options: ShellJobRegistryOptions;
  private readonly jobs = new Map<string, ShellJob>();
  private readonly handles = new Map<string, SandboxBackgroundJob>();
  private readonly finishListeners = new Set<(job: ShellJob) => void>();
  private readonly pendingLogWrites = new Set<Promise<void>>();
  private sequence = 0;

  constructor(options: ShellJobRegistryOptions) {
    this.options = options;
  }

  get size(): number {
    return this.jobs.size;
  }

  onFinished(listener: (job: ShellJob) => void): () => void {
    this.finishListeners.add(listener);
    return () => {
      this.finishListeners.delete(listener);
    };
  }

  /** 移除较早的已结束任务，保留最近 keep 个 */
  prune(keep: number): void {
    const finished = [...this.jobs.values()].filter((job) => job.status !== "running");
    for (const job of finished.slice(0, Math.max(0, finished.length - keep))) {
      this.jobs.delete(job.id);
    }
  }

  /** 登记一个由沙箱启动的后台命令 */
  register(command: string, handle: SandboxBackgroundJob): ShellJob {
    const id = `job_${Date.now().toString(36)}_${(++this.sequence).toString(36)}`;
    const state: MutableShellJob = {
      id,
      command,
      startedAt: Date.now(),
      status: "running",
      readOutput: () => handle.readOutput(),
      finished: undefined as unknown as Promise<ShellJob>
    };
    const job = state as ShellJob;
    this.handles.set(id, handle);
    this.jobs.set(id, job);
    state.finished = handle.result.then(
      async (result: SandboxExecResult) => {
        state.exitCode = result.exitCode;
        state.status = "completed";
        await this.writeLog(job, result);
        this.handles.delete(id);
        this.notifyFinished(job);
        return job;
      },
      (err: unknown) => {
        state.status = err instanceof BackgroundJobTerminatedError ? "terminated" : "failed";
        state.error = err instanceof Error ? err.message : String(err);
        this.handles.delete(id);
        this.notifyFinished(job);
        return job;
      }
    );
    return job;
  }

  assertCapacity(): void {
    this.prune(this.options.maxJobs * 4);
    const running = [...this.jobs.values()].filter((job) => job.status === "running").length;
    if (running >= this.options.maxJobs) {
      throw new Error(
        `后台任务数量已达上限（${this.options.maxJobs}）。请先用 wait_for_job 等待已有任务结束。`
      );
    }
  }

  get(id: string): ShellJob | undefined {
    return this.jobs.get(id);
  }

  list(): ShellJob[] {
    return [...this.jobs.values()];
  }

  /** 终止任务；已结束的任务原样返回 */
  terminate(id: string): ShellJob | undefined {
    const job = this.jobs.get(id);
    if (job?.status === "running") {
      this.handles.get(id)?.terminate();
    }
    return job;
  }

  /**
   * 终止任务并等待其进入终态（最多 waitMs 毫秒）。
   * 超时仍返回当前任务快照，由调用方提示用户稍后查看最终状态。
   */
  async kill(id: string, waitMs = 2_000, signal?: AbortSignal): Promise<ShellJob | undefined> {
    const job = this.jobs.get(id);
    if (!job) {
      return undefined;
    }
    if (job.status !== "running") {
      return job;
    }
    this.handles.get(id)?.terminate();
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(0, waitMs));
      signal?.addEventListener("abort", finish, { once: true });
      if (signal?.aborted) {
        finish();
        return;
      }
      void job.finished.then(finish);
    });
    return job;
  }

  /** 等待任务结束；超过 timeoutMs 时返回仍在运行的任务，不终止它 */
  async wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<ShellJob> {
    const job = this.jobs.get(id);
    if (!job) {
      throw new Error(`后台任务不存在: ${id}`);
    }
    if (job.status !== "running") {
      return job;
    }
    return new Promise<ShellJob>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(job);
      }, timeoutMs);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new Error("等待已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      void job.finished.then((done) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(done);
      });
    });
  }

  /** 等待所有日志写入完成（供测试与优雅退出使用） */
  async flush(): Promise<void> {
    await Promise.all([...this.pendingLogWrites]);
  }

  /** 终止全部仍在运行的任务，并等待它们结束 */
  async dispose(): Promise<void> {
    const running = [...this.jobs.values()].filter((job) => job.status === "running");
    for (const job of running) {
      this.handles.get(job.id)?.terminate();
    }
    await Promise.all(running.map((job) => job.finished));
    await this.flush();
  }

  private notifyFinished(job: ShellJob): void {
    for (const listener of this.finishListeners) {
      try {
        listener(job);
      } catch {
        // 监听方异常不影响任务状态
      }
    }
  }

  private writeLog(job: ShellJob, result: SandboxExecResult): Promise<void> {
    if (!this.options.logDir) {
      return Promise.resolve();
    }
    const logDir = this.options.logDir;
    const write = (async () => {
      try {
        await mkdir(logDir, { recursive: true });
        const logPath = join(logDir, `${job.id}.log`);
        await writeFile(
          logPath,
          [
            `command: ${job.command}`,
            `exitCode: ${result.exitCode}`,
            `finishedAt: ${new Date().toISOString()}`,
            "--- stdout ---",
            result.stdout,
            "--- stderr ---",
            result.stderr
          ].join("\n"),
          "utf8"
        );
        (job as MutableShellJob).logPath = logPath;
      } catch {
        // 日志写入失败不影响任务结果，输出仍可通过 job_output 查看
      }
    })();
    this.pendingLogWrites.add(write);
    void write.then(() => {
      this.pendingLogWrites.delete(write);
    });
    return write;
  }
}
