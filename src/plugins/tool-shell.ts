/**
 * LinCode - 受控终端命令工具插件 (tool-shell)
 *
 * 注册 run_command，并在启用了后台任务时一并注册 job_output 与 wait_for_job。
 * 后台任务结束后，完整输出写入日志文件，并在模型的下一步补充一条结束提示。
 */

import { join } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentInstructionRegistryKey,
  SandboxServiceKey,
  ToolRegistryKey
} from "../contracts/services.ts";
import {
  createJobOutputTool,
  createKillJobTool,
  createListJobsTool,
  createShellExecTool,
  createWaitForJobTool,
  type ShellExecOptions
} from "../tools/shell-exec.ts";
import { ShellJobRegistry, type ShellJob } from "../tools/shell-jobs.ts";

export interface ShellToolPluginConfig {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  defaultTimeoutMs?: number | undefined;
  maxTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
  /** 命令超过 timeoutMs 时的处理方式：background（默认）转为后台任务，kill 终止命令 */
  timeoutBehavior: "background" | "kill";
  /** 同时存在的后台任务上限 */
  maxBackgroundJobs: number;
  /** 后台任务日志目录；设为 false 时不写日志文件 */
  backgroundLogDir: string | false;
}

function parsePositiveNumber(raw: unknown, field: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`配置格式非法: tool-shell.${field} 必须是正数`);
  }
  return raw;
}

export function createShellToolPlugin(): PluginDefinition<ShellToolPluginConfig> {
  return {
    id: "tool-shell",
    version: "1.1.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],
    optionalRequires: [SandboxServiceKey, AgentInstructionRegistryKey],

    validateConfig(raw: unknown): ShellToolPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      const timeoutBehaviorRaw = r["timeoutBehavior"] ?? "background";
      if (timeoutBehaviorRaw !== "background" && timeoutBehaviorRaw !== "kill") {
        throw new Error("配置格式非法: tool-shell.timeoutBehavior 必须是 background 或 kill");
      }
      const maxBackgroundJobsRaw = r["maxBackgroundJobs"];
      if (
        maxBackgroundJobsRaw !== undefined &&
        (typeof maxBackgroundJobsRaw !== "number" ||
          !Number.isInteger(maxBackgroundJobsRaw) ||
          maxBackgroundJobsRaw < 1 ||
          maxBackgroundJobsRaw > 32)
      ) {
        throw new Error("配置格式非法: tool-shell.maxBackgroundJobs 必须是 1–32 的整数");
      }
      const logDirRaw = r["backgroundLogDir"];
      if (logDirRaw !== undefined && logDirRaw !== false && (typeof logDirRaw !== "string" || logDirRaw.trim() === "")) {
        throw new Error("配置格式非法: tool-shell.backgroundLogDir 必须是非空字符串或 false");
      }
      const workspaceStateDir =
        typeof r["workspaceStateDir"] === "string" && r["workspaceStateDir"].trim() !== ""
          ? r["workspaceStateDir"].trim()
          : ".lincode";
      return {
        rootDir,
        workspaceStateDir,
        defaultTimeoutMs: parsePositiveNumber(r["defaultTimeoutMs"], "defaultTimeoutMs"),
        maxTimeoutMs: parsePositiveNumber(r["maxTimeoutMs"], "maxTimeoutMs"),
        maxOutputBytes: parsePositiveNumber(r["maxOutputBytes"], "maxOutputBytes"),
        timeoutBehavior: timeoutBehaviorRaw,
        maxBackgroundJobs: typeof maxBackgroundJobsRaw === "number" ? maxBackgroundJobsRaw : 8,
        backgroundLogDir: logDirRaw === false ? false : typeof logDirRaw === "string" ? logDirRaw : join(rootDir, workspaceStateDir, "jobs")
      };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const sandbox = ctx.getOptional(SandboxServiceKey);
      const jobs = new ShellJobRegistry({
        maxJobs: config.maxBackgroundJobs,
        logDir: config.backgroundLogDir === false ? undefined : config.backgroundLogDir
      });

      ctx.onDispose(
        registry.register(
          createShellExecTool({
            rootDir: config.rootDir,
            workspaceStateDir: config.workspaceStateDir,
            defaultTimeoutMs: config.defaultTimeoutMs,
            maxTimeoutMs: config.maxTimeoutMs,
            maxOutputBytes: config.maxOutputBytes,
            sandbox,
            jobs,
            timeoutBehavior: config.timeoutBehavior
          } satisfies ShellExecOptions)
        )
      );

      if (config.timeoutBehavior !== "kill") {
        ctx.onDispose(registry.register(createJobOutputTool({ jobs, maxOutputBytes: config.maxOutputBytes })));
        ctx.onDispose(registry.register(createWaitForJobTool({ jobs })));
        ctx.onDispose(registry.register(createListJobsTool({ jobs })));
        ctx.onDispose(registry.register(createKillJobTool({ jobs })));
      }

      // 后台任务在模型的下一步开始前汇报结束状态，避免模型反复轮询
      const instructions = ctx.getOptional(AgentInstructionRegistryKey);
      if (instructions) {
        const finishedNotices: string[] = [];
        ctx.onDispose(
          jobs.onFinished((job: ShellJob) => {
            const statusLabel =
              job.status === "completed"
                ? "已完成"
                : job.status === "terminated"
                  ? "已被终止"
                  : "执行失败";
            const exitText = job.exitCode !== undefined ? `，退出码 ${job.exitCode}` : "";
            const errorText = job.error ? `，错误：${job.error}` : "";
            finishedNotices.push(
              `[后台任务结束] ${job.id}（命令：${job.command}）${statusLabel}${exitText}${errorText}` +
                (job.logPath ? `，完整输出见 ${job.logPath}` : "") +
                "。可用 job_output 查看输出后继续后续步骤。"
            );
          })
        );
        ctx.onDispose(
          instructions.register({
            id: "tool-shell-background-jobs",
            contribute() {
              if (finishedNotices.length === 0) {
                return [];
              }
              const notices = finishedNotices.splice(0, finishedNotices.length);
              return notices;
            }
          })
        );
      }

      ctx.onDispose(() => {
        void jobs.dispose();
      });
    }
  };
}
