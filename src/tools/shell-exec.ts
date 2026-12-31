/**
 * LinCode - 受控终端命令执行工具 (run_command / job_output / wait_for_job)
 *
 * 必须配合 policy-mode (Build 模式) 使用：
 * 1. 工作目录限制在 rootDir 内部（通过 path-guard 校验，拒绝越界与敏感路径）；
 * 2. 通过 SandboxService（L1 本地隔离 / L2 Docker 容器）执行命令，支持超时与 AbortSignal 协同取消；
 * 3. 限制 stdout/stderr 返回字节数，防止超长输出撑爆上下文；
 * 4. 命令超过 timeoutMs 仍未结束时，可转为后台任务继续运行（需要沙箱支持），之后用
 *    wait_for_job 等待、job_output 查看输出，避免长时间构建、测试被直接杀掉。
 */

import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SandboxService } from "../contracts/services.ts";
import type { ToolDefinition } from "../contracts/tool.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/path-guard.ts";
import { createLocalSandboxService, truncateUtf8 } from "./sandbox-local.ts";
import type { ShellJob, ShellJobRegistry } from "./shell-jobs.ts";

export interface RuntimeShellInfo {
  readonly platform: NodeJS.Platform;
  readonly shellName: string;
  readonly isWindowsCmd: boolean;
  readonly toolHint: string;
  readonly promptHint: string;
}

/**
 * 描述当前 run_command 实际使用的系统 Shell，与 sandbox-local 的 `spawn(..., { shell: true })` 行为保持一致。
 * 不宣称使用 PowerShell，避免模型误用不支持的命令语法。
 */
export function describeRuntimeShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): RuntimeShellInfo {
  if (platform === "win32") {
    const comspec = (env.ComSpec || env.COMSPEC || "cmd.exe").trim() || "cmd.exe";
    const shellName = comspec.split(/[\\/]/).pop() || "cmd.exe";
    return {
      platform,
      shellName,
      isWindowsCmd: true,
      toolHint:
        `当前环境：Windows，run_command 实际通过 ${shellName} 执行（非 bash/PowerShell）。` +
        `请使用 cmd.exe 语法（如 dir、type、&&，勿用 ls、cat、rm、;）；` +
        `浏览目录、读取或检索文件优先使用 list_files、read_file、glob、grep 工具。`,
      promptHint:
        `运行环境信息：当前系统为 Windows，run_command 实际由 ${shellName}（cmd.exe）执行，不是 bash 或 PowerShell。` +
        `执行终端命令时请使用 cmd.exe 语法（如 dir、type、&&，勿用 ls、cat、rm、;）；` +
        `查看目录、读取和搜索文件请优先使用 list_files、read_file、glob、grep 等内置文件工具。`
    };
  }
  const shellName = (env.SHELL || "/bin/sh").trim() || "/bin/sh";
  return {
    platform,
    shellName,
    isWindowsCmd: false,
    toolHint:
      `当前环境：${platform}，run_command 通过系统 Shell 执行（默认 /bin/sh）。` +
      `浏览目录、读取或检索文件优先使用 list_files、read_file、glob、grep 工具。`,
    promptHint:
      `运行环境信息：当前系统为 ${platform}，run_command 通过系统 Shell（默认 /bin/sh）执行。` +
      `查看目录、读取和搜索文件请优先使用 list_files、read_file、glob、grep 等内置文件工具。`
  };
}

export interface ShellExecOptions {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  defaultTimeoutMs?: number | undefined;
  maxTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  sandbox?: SandboxService | undefined;
  /** 后台任务登记表；提供后 run_command 才支持后台运行 */
  jobs?: ShellJobRegistry | undefined;
  /** 命令超过 timeoutMs 时的处理方式：background 转为后台任务（默认），kill 终止命令 */
  timeoutBehavior?: "background" | "kill" | undefined;
  /** 仅用于测试或显式覆盖环境提示 */
  platform?: NodeJS.Platform | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
/** 转为后台任务时随结果返回的输出尾部字符数 */
const BACKGROUND_TAIL_CHARS = 2000;

function tail(text: string, chars: number): string {
  return text.length > chars ? `…${text.slice(-chars)}` : text;
}

const MAX_SPILLED_OUTPUT_FILES = 30;

export function formatHeadTailUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  const headBudget = Math.max(64, Math.floor(maxBytes * 0.35));
  const tailBudget = Math.max(64, Math.floor(maxBytes * 0.6));
  let headEnd = Math.min(buf.length, headBudget);
  while (headEnd > 0 && (buf[headEnd]! & 0b1100_0000) === 0b1000_0000) {
    headEnd -= 1;
  }
  const headText = buf.subarray(0, headEnd).toString("utf8");
  const tailRes = tailUtf8(text, tailBudget);
  return {
    text: `${headText}\n... [已省略中间输出] ...\n${tailRes.text}`,
    truncated: true
  };
}

async function spillCommandOutput(
  rootDir: string,
  workspaceStateDir: string,
  command: string,
  stdout: string,
  stderr: string
): Promise<string | undefined> {
  try {
    const stateDir = workspaceStateDir.trim() || ".lincode";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const rand = randomBytes(3).toString("hex");
    const relPath = `${stateDir}/tool-outputs/cmd-${stamp}-${rand}.log`;
    const absPath = await resolveSafeWritePath(rootDir, relPath);
    await mkdir(dirname(absPath), { recursive: true });
    const body =
      `# command: ${command}\n` +
      `# timestamp: ${new Date().toISOString()}\n\n` +
      `=== STDOUT ===\n${stdout}\n` +
      (stderr ? `\n=== STDERR ===\n${stderr}\n` : "");
    await writeFile(absPath, body, "utf-8");

    const outDir = join(rootDir, stateDir, "tool-outputs");
    const entries = await readdir(outDir);
    if (entries.length > MAX_SPILLED_OUTPUT_FILES) {
      const sorted = [...entries].filter((n) => n.endsWith(".log")).sort();
      const stale = sorted.slice(0, Math.max(0, sorted.length - MAX_SPILLED_OUTPUT_FILES));
      for (const name of stale) {
        await rm(join(outDir, name), { force: true }).catch(() => {});
      }
    }
    return relPath.replace(/\\/g, "/");
  } catch {
    return undefined;
  }
}

/** 按字节上限截取文本尾部，不截断半个多字节字符 */
export function tailUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

function unknownField(args: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) {
      throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
    }
  }
}

function jobSummary(job: ShellJob): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    jobId: job.id,
    command: job.command,
    status: job.status,
    startedAt: new Date(job.startedAt).toISOString()
  };
  if (job.exitCode !== undefined) {
    payload["exitCode"] = job.exitCode;
  }
  if (job.error !== undefined) {
    payload["error"] = job.error;
  }
  if (job.logPath !== undefined) {
    payload["logPath"] = job.logPath;
  }
  return payload;
}

function describeJob(job: ShellJob, includeOutput: boolean, maxOutputBytes: number): string {
  const payload = jobSummary(job);
  if (includeOutput) {
    const output = job.readOutput();
    const out = tailUtf8(output.stdout, maxOutputBytes);
    const err = tailUtf8(output.stderr, maxOutputBytes);
    payload["stdout"] = out.text;
    payload["stderr"] = err.text;
    payload["truncated"] = out.truncated || err.truncated;
    if (job.status === "running") {
      payload["note"] = "任务仍在运行，以上是目前产生的输出；结束后可用 job_output 查看完整结果。";
    }
  }
  return JSON.stringify(payload, null, 2);
}

export function createShellExecTool(options: ShellExecOptions): ToolDefinition {
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTimeout = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const sandbox = options.sandbox ?? createLocalSandboxService({ rootDir: options.rootDir });
  const jobs = options.jobs;
  const shellInfo = describeRuntimeShell(options.platform ?? process.platform);

  return {
    name: "run_command",
    description:
      "在工作目录内通过执行沙箱运行受控终端命令，返回 exitCode、stdout、stderr 与 sandbox（仅 Build 模式可用）。" +
      shellInfo.toolHint +
      "命令超过 timeoutMs 仍未结束时不会被打断，而是转为后台任务并返回 jobId；之后用 wait_for_job 等待结束、用 job_output 查看输出。" +
      "构建、测试等耗时命令可直接设置 background=true 立即转入后台；可用 list_jobs 查看全部后台任务，用 kill_job 终止任务。",
    metadata: { readOnly: false, category: "tool", shortDescription: "运行终端命令" },
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: `要执行的终端命令（${shellInfo.isWindowsCmd ? "cmd.exe 语法，勿用 ls" : "POSIX sh 语法"}）` },
        cwd: { type: "string", description: "可选：相对于工作目录的执行子目录" },
        timeoutMs: {
          type: "number",
          description: `可选：等待命令结束的时间（毫秒，上限 ${maxTimeout}）；超过后转为后台任务`
        },
        background: {
          type: "boolean",
          description: "可选：为 true 时不等待命令结束，直接作为后台任务启动"
        }
      },
      required: ["command"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      unknownField(args, ["command", "cwd", "timeoutMs", "background"]);

      const rawCommand = args["command"];
      if (typeof rawCommand !== "string" || rawCommand.trim() === "") {
        throw new Error("参数校验失败: command 必须是非空字符串");
      }
      if (rawCommand.includes("\0")) {
        throw new Error("参数校验失败: command 包含非法空字节");
      }
      if (args["background"] !== undefined && typeof args["background"] !== "boolean") {
        throw new Error("参数校验失败: background 必须是布尔值");
      }

      let execCwd = await resolveSafeExistingPath(options.rootDir, ".");
      if (args["cwd"] !== undefined) {
        if (typeof args["cwd"] !== "string" || args["cwd"].trim() === "") {
          throw new Error("参数校验失败: cwd 必须是非空字符串");
        }
        execCwd = await resolveSafeExistingPath(options.rootDir, args["cwd"]);
      }

      let timeoutMs = defaultTimeout;
      if (args["timeoutMs"] !== undefined) {
        if (typeof args["timeoutMs"] !== "number" || !Number.isFinite(args["timeoutMs"]) || args["timeoutMs"] <= 0) {
          throw new Error("参数校验失败: timeoutMs 必须是正数");
        }
        timeoutMs = Math.min(Math.floor(args["timeoutMs"]), maxTimeout);
      }

      if (signal?.aborted) {
        throw new Error("命令执行已取消");
      }

      const request = { command: rawCommand, cwd: execCwd, timeoutMs, maxOutputBytes };
      const backgroundRequested = args["background"] === true;
      const canRunInBackground =
        jobs !== undefined && typeof sandbox.start === "function" &&
        (backgroundRequested || options.timeoutBehavior !== "kill");

      if (canRunInBackground) {
        jobs!.assertCapacity();
        const job = jobs!.register(rawCommand, await sandbox.start!(request));
        if (backgroundRequested) {
          return JSON.stringify(
            {
              background: true,
              jobId: job.id,
              status: job.status,
              message:
                "命令已在后台启动，不会被等待。可用 wait_for_job 等待它结束、job_output 查看输出、list_jobs 查看全部后台任务，或用 kill_job 终止。"
            },
            null,
            2
          );
        }
        return await waitForJobOrHandoff(job, timeoutMs, signal);
      }

      const result = await sandbox.execute(request, signal);
      return await formatResult(
        result.exitCode,
        result.stdout,
        result.stderr,
        result.truncated,
        result.sandboxKind,
        maxOutputBytes,
        { rootDir: options.rootDir, workspaceStateDir: options.workspaceStateDir ?? ".lincode", command: rawCommand }
      );
    }
  };

  async function waitForJobOrHandoff(job: ShellJob, waitMs: number, signal?: AbortSignal): Promise<string> {
    const registry = jobs!;
    const onAbort = (): void => {
      registry.terminate(job.id);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        job.finished.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), waitMs);
        })
      ]);
      if (signal?.aborted) {
        throw new Error("命令执行已取消");
      }
      if (timedOut) {
        const output = job.readOutput();
        return JSON.stringify(
          {
            background: true,
            jobId: job.id,
            status: job.status,
            message: `命令在 ${waitMs} 毫秒内没有结束，已转为后台任务继续运行。可用 wait_for_job 等待结束、job_output 查看输出、list_jobs 查看全部任务，或用 kill_job 终止。`,
            stdout: tail(output.stdout, BACKGROUND_TAIL_CHARS),
            stderr: tail(output.stderr, BACKGROUND_TAIL_CHARS)
          },
          null,
          2
        );
      }
      if (job.status !== "completed") {
        throw new Error(job.error ?? "后台命令异常结束");
      }
      const output = job.readOutput();
      return await formatResult(
        job.exitCode ?? -1,
        output.stdout,
        output.stderr,
        false,
        sandbox.getInfo().kind,
        maxOutputBytes,
        { rootDir: options.rootDir, workspaceStateDir: options.workspaceStateDir ?? ".lincode", command: job.command }
      );
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

async function formatResult(
  exitCode: number,
  stdout: string,
  stderr: string,
  truncated: boolean,
  sandboxKind: string,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spill?: { rootDir: string; workspaceStateDir: string; command: string }
): Promise<string> {
  const stdoutBytes = Buffer.byteLength(stdout, "utf8");
  const stderrBytes = Buffer.byteLength(stderr, "utf8");
  const needsSpill = truncated || stdoutBytes > maxOutputBytes || stderrBytes > maxOutputBytes;
  if (!needsSpill) {
    return JSON.stringify(
      {
        exitCode,
        stdout,
        stderr,
        truncated: false,
        sandbox: sandboxKind
      },
      null,
      2
    );
  }
  const outputFile = spill
    ? await spillCommandOutput(spill.rootDir, spill.workspaceStateDir, spill.command, stdout, stderr)
    : undefined;
  const out = formatHeadTailUtf8(stdout, maxOutputBytes);
  const err = formatHeadTailUtf8(stderr, maxOutputBytes);
  return JSON.stringify(
    {
      exitCode,
      stdout: out.text,
      stderr: err.text,
      truncated: true,
      sandbox: sandboxKind,
      totalStdoutBytes: stdoutBytes,
      totalStderrBytes: stderrBytes,
      ...(outputFile
        ? {
            outputFile,
            note: `输出超出上限，完整内容已保存至 ${outputFile}，可用 read_file（按行范围）或 grep 查阅。`
          }
        : {})
    },
    null,
    2
  );
}

/** 创建查询后台任务输出的工具 (`job_output`) */
export function createJobOutputTool(options: { jobs: ShellJobRegistry; maxOutputBytes?: number | undefined }): ToolDefinition {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  return {
    name: "job_output",
    description:
      "查看后台命令任务的当前状态与输出。waitMs 大于 0 时先等待任务结束（最多该毫秒数）再返回；" +
      "任务仍在运行时返回目前已产生的输出，结束后返回完整输出及其日志文件路径。",
    metadata: { readOnly: true, category: "tool", shortDescription: "查看后台命令输出" },
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "run_command 返回的 jobId" },
        waitMs: {
          type: "number",
          description: `可选：最多等待任务结束的毫秒数（默认 0，上限 ${DEFAULT_MAX_TIMEOUT_MS}）`
        }
      },
      required: ["jobId"],
      additionalProperties: false
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      unknownField(args, ["jobId", "waitMs"]);
      const jobId = args["jobId"];
      if (typeof jobId !== "string" || jobId.trim() === "") {
        throw new Error("参数校验失败: jobId 必须是非空字符串");
      }
      let waitMs = 0;
      if (args["waitMs"] !== undefined) {
        if (typeof args["waitMs"] !== "number" || !Number.isFinite(args["waitMs"]) || args["waitMs"] < 0) {
          throw new Error("参数校验失败: waitMs 必须是不小于 0 的数字");
        }
        waitMs = Math.min(Math.floor(args["waitMs"]), DEFAULT_MAX_TIMEOUT_MS);
      }
      const job = options.jobs.get(jobId);
      if (!job) {
        throw new Error(`后台任务不存在: ${jobId}`);
      }
      const current = waitMs > 0 ? await options.jobs.wait(jobId, waitMs, signal) : job;
      return describeJob(current, true, maxOutputBytes);
    }
  };
}

/** 创建等待后台任务结束的工具 (`wait_for_job`) */
export function createWaitForJobTool(options: { jobs: ShellJobRegistry }): ToolDefinition {
  return {
    name: "wait_for_job",
    description:
      "等待后台命令任务结束，返回它的最终状态；超过 timeoutMs 仍未结束时返回当前状态，任务不会被终止。" +
      "任务结束后可用 job_output 查看输出。",
    metadata: { readOnly: true, category: "tool", shortDescription: "等待后台命令结束" },
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "run_command 返回的 jobId" },
        timeoutMs: {
          type: "number",
          description: `可选：最多等待的毫秒数（默认 ${DEFAULT_WAIT_TIMEOUT_MS}，上限 ${DEFAULT_MAX_TIMEOUT_MS}）`
        }
      },
      required: ["jobId"],
      additionalProperties: false
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      unknownField(args, ["jobId", "timeoutMs"]);
      const jobId = args["jobId"];
      if (typeof jobId !== "string" || jobId.trim() === "") {
        throw new Error("参数校验失败: jobId 必须是非空字符串");
      }
      let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
      if (args["timeoutMs"] !== undefined) {
        if (typeof args["timeoutMs"] !== "number" || !Number.isFinite(args["timeoutMs"]) || args["timeoutMs"] <= 0) {
          throw new Error("参数校验失败: timeoutMs 必须是正数");
        }
        timeoutMs = Math.min(Math.floor(args["timeoutMs"]), DEFAULT_MAX_TIMEOUT_MS);
      }
      const job = await options.jobs.wait(jobId, timeoutMs, signal);
      const payload: Record<string, unknown> = {
        jobId: job.id,
        command: job.command,
        status: job.status
      };
      if (job.exitCode !== undefined) {
        payload["exitCode"] = job.exitCode;
      }
      if (job.error !== undefined) {
        payload["error"] = job.error;
      }
      payload["hint"] =
        job.status === "running"
          ? "任务仍在运行，可稍后再次等待，或先用 job_output 查看已有输出。"
          : "任务已结束，可用 job_output 查看输出。";
      return JSON.stringify(payload, null, 2);
    }
  };
}

/** 创建列出全部后台任务的工具 (`list_jobs`，只读、无副作用) */
export function createListJobsTool(options: { jobs: ShellJobRegistry }): ToolDefinition {
  return {
    name: "list_jobs",
    description:
      "列出当前全部后台命令任务的 jobId、command、status、startedAt、exitCode 与日志文件路径 logPath。" +
      "任务仍在运行时可用 job_output 查看输出、wait_for_job 等待结束，或用 kill_job 终止。",
    metadata: { readOnly: true, category: "tool", shortDescription: "列出后台命令任务" },
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    async execute(args: Record<string, unknown>): Promise<string> {
      unknownField(args, []);
      const summaries = options.jobs
        .list()
        .slice()
        .sort((left, right) => left.startedAt - right.startedAt)
        .map(jobSummary);
      return JSON.stringify({ total: summaries.length, jobs: summaries }, null, 2);
    }
  };
}

/** 创建终止后台任务的工具 (`kill_job`) */
export function createKillJobTool(options: { jobs: ShellJobRegistry }): ToolDefinition {
  return {
    name: "kill_job",
    description:
      "按 jobId 终止运行中的后台命令任务，并返回终止后的最新状态。" +
      "对已经结束的任务调用是安全的，会原样返回其状态而不会报错。",
    metadata: { readOnly: false, category: "tool", shortDescription: "终止后台命令任务" },
    parameters: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "run_command 或 list_jobs 返回的 jobId" }
      },
      required: ["jobId"],
      additionalProperties: false
    },
    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      unknownField(args, ["jobId"]);
      const jobId = args["jobId"];
      if (typeof jobId !== "string" || jobId.trim() === "") {
        throw new Error("参数校验失败: jobId 必须是非空字符串");
      }
      const existing = options.jobs.get(jobId);
      if (!existing) {
        throw new Error(`后台任务不存在: ${jobId}`);
      }
      const wasRunning = existing.status === "running";
      const job = wasRunning ? await options.jobs.kill(jobId, 2_000, signal) : existing;
      if (!job) {
        throw new Error(`后台任务不存在: ${jobId}`);
      }
      const payload = jobSummary(job);
      payload["message"] = !wasRunning
        ? "任务已结束，无需终止。"
        : job.status === "running"
          ? "终止信号已发送，任务仍在结束中；可稍后用 list_jobs 或 job_output 查看最终状态。"
          : "后台任务已终止。";
      return JSON.stringify(payload, null, 2);
    }
  };
}
