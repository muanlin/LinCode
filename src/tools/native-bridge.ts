/**
 * LinCode - C/C++ 原生扩展子进程 NDJSON 通信桥 (native-bridge)
 *
 * 按路线图设计：优先采用子进程 NDJSON 协议隔离原生 C/C++ 扩展，
 * 避免原生指针/段错误拖垮 Node.js 主进程，并复用环境变量清洗与输出截断。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import type { JsonSchemaObject } from "../contracts/tool.ts";
import { sanitizeSandboxEnv, truncateUtf8 } from "./sandbox-local.ts";

export interface NativeToolSpec {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export interface NativeWorkerConfig {
  id: string;
  command: string;
  args: string[];
  tools: NativeToolSpec[];
  timeoutMs: number;
  maxOutputBytes: number;
  allowedEnvKeys?: readonly string[] | undefined;
}

interface PendingCall {
  resolve: (output: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class NativeBridgeClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: Interface;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private closed = false;
  private killTimer: NodeJS.Timeout | undefined;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(config: NativeWorkerConfig, onStderr?: (line: string) => void) {
    this.timeoutMs = config.timeoutMs;
    this.maxOutputBytes = config.maxOutputBytes;
    const env = sanitizeSandboxEnv(process.env, config.allowedEnvKeys);

    this.child = spawn(config.command, config.args, {
      env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text && onStderr) {
        onStderr(truncateUtf8(text, 512).text);
      }
    });

    this.rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      const r = msg as Record<string, unknown>;
      if (typeof r["id"] !== "number") return;

      const entry = this.pending.get(r["id"]);
      if (!entry) return;
      this.pending.delete(r["id"]);
      clearTimeout(entry.timer);

      if (r["ok"] === false) {
        const errMsg = typeof r["error"] === "string" ? r["error"] : "原生扩展执行失败";
        entry.reject(new Error(errMsg));
        return;
      }

      const rawOut = typeof r["output"] === "string" ? r["output"] : JSON.stringify(r["output"] ?? "");
      entry.resolve(truncateUtf8(rawOut, this.maxOutputBytes).text);
    });

    this.child.on("exit", (code) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      this.failAll(new Error(`原生扩展进程已退出 (code=${String(code)})`));
    });

    this.child.on("error", (err) => {
      this.failAll(new Error(`原生扩展进程启动失败: ${err.message}`));
    });
  }

  private failAll(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  callTool(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    if (this.closed) {
      return Promise.reject(new Error("原生扩展连接已关闭"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("原生扩展调用已取消"));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`原生扩展工具 '${toolName}' 执行超时 (${this.timeoutMs}ms)`));
      }, this.timeoutMs);

      const onAbort = (): void => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`原生扩展工具 '${toolName}' 已取消`));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
        timer
      });

      this.child.stdin.write(`${JSON.stringify({ id, tool: toolName, args })}\n`);
    });
  }

  close(): void {
    this.failAll(new Error("原生扩展连接已主动关闭"));
    this.rl.close();
    if (!this.child.stdin.destroyed) {
      this.child.stdin.end();
    }
    if (!this.child.killed && this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      this.killTimer = setTimeout(() => {
        if (this.child.exitCode === null && !this.child.killed) {
          this.child.kill("SIGKILL");
        }
      }, 500);
      this.killTimer.unref();
    }
  }
}
