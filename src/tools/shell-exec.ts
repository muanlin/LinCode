/**
 * LinCode - 受控终端命令执行工具 (run_command)
 *
 * 必须配合 policy-mode (Build 模式) 使用：
 * 1. 工作目录限制在 rootDir 内部（通过 path-guard 校验，拒绝越界与敏感路径）；
 * 2. 支持超时限制与 AbortSignal 协同取消；
 * 3. 限制 stdout/stderr 返回字节数，防止超长输出撑爆上下文。
 */

import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import type { ToolDefinition } from "../contracts/tool.ts";
import { resolveSafeExistingPath } from "./path-guard.ts";

export interface ShellExecOptions {
  rootDir: string;
  defaultTimeoutMs?: number | undefined;
  maxTimeoutMs?: number | undefined;
  maxOutputBytes?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32_768;

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf-8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: buf.subarray(0, maxBytes).toString("utf-8"),
    truncated: true
  };
}

export function createShellExecTool(options: ShellExecOptions): ToolDefinition {
  const defaultTimeout = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTimeout = options.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return {
    name: "run_command",
    description:
      "在工作目录内执行受控终端命令并返回 exitCode、stdout 与 stderr（仅 Build 模式可用）。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的终端命令" },
        cwd: { type: "string", description: "可选：相对于工作目录的执行子目录" },
        timeoutMs: {
          type: "number",
          description: `可选：超时时间（毫秒，上限 ${maxTimeout}）`
        }
      },
      required: ["command"],
      additionalProperties: false
    },

    async execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
      for (const key of Object.keys(args)) {
        if (key !== "command" && key !== "cwd" && key !== "timeoutMs") {
          throw new Error(`参数校验失败: 存在未知字段 '${key}'`);
        }
      }

      const rawCommand = args["command"];
      if (typeof rawCommand !== "string" || rawCommand.trim() === "") {
        throw new Error("参数校验失败: command 必须是非空字符串");
      }
      if (rawCommand.includes("\0")) {
        throw new Error("参数校验失败: command 包含非法空字节");
      }

      let execCwd = await realpath(options.rootDir);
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

      return new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(rawCommand, {
          cwd: execCwd,
          shell: true,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"]
        });

        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;

        const finish = (fn: () => void): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn();
        };

        const killChild = (): void => {
          try {
            child.kill();
          } catch {
            // ignore
          }
        };

        const onAbort = (): void => {
          killChild();
          finish(() => rejectPromise(new Error("命令执行已取消")));
        };

        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          killChild();
          finish(() => rejectPromise(new Error(`命令执行超时（>${timeoutMs}ms）`)));
        }, timeoutMs);

        child.stdout?.setEncoding("utf-8");
        child.stderr?.setEncoding("utf-8");

        child.stdout?.on("data", (chunk: string) => {
          if (Buffer.byteLength(stdout, "utf-8") < maxOutputBytes * 2) {
            stdout += chunk;
          }
        });

        child.stderr?.on("data", (chunk: string) => {
          if (Buffer.byteLength(stderr, "utf-8") < maxOutputBytes * 2) {
            stderr += chunk;
          }
        });

        child.on("error", (err: Error) => {
          finish(() => rejectPromise(new Error(`命令启动失败: ${err.message}`)));
        });

        child.on("close", (code: number | null) => {
          if (timedOut) {
            return;
          }
          const outRes = truncateUtf8(stdout, maxOutputBytes);
          const errRes = truncateUtf8(stderr, maxOutputBytes);
          const payload = {
            exitCode: code ?? -1,
            stdout: outRes.text,
            stderr: errRes.text,
            truncated: outRes.truncated || errRes.truncated
          };
          finish(() => resolvePromise(JSON.stringify(payload, null, 2)));
        });
      });
    }
  };
}
