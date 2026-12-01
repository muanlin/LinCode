/**
 * LinCode - P8-2 本地 MCP Stdio 客户端插件 (mcp-client)
 *
 * 通过标准 JSON-RPC 2.0 over stdio 连接本地 MCP 服务，
 * 将发现的远程工具映射为内部 ToolDefinition 并注册到 ToolRegistry，
 * 因此同样受 PolicyService / ApprovalPort 统一策略管控。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import type { JsonSchemaObject } from "../contracts/tool.ts";
import { APP_VERSION } from "../version.ts";

export interface McpServerConfig {
  serverName: string;
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface McpClientConfig {
  servers: McpServerConfig[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioMcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly rl: Interface;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private killTimer: NodeJS.Timeout | undefined;
  private readonly timeoutMs: number;

  constructor(
    command: string,
    args: string[],
    timeoutMs: number,
    onStderr?: (line: string) => void
  ) {
    this.timeoutMs = timeoutMs;
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });

    // 持续消费 stderr，避免子进程输出超过 OS 管道缓冲 (64KB) 时阻塞死锁
    this.child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text && onStderr) {
        onStderr(text.length > 500 ? `${text.slice(0, 500)}...` : text);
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

      if (r["error"] !== undefined) {
        const errObj = r["error"] as { message?: unknown };
        entry.reject(new Error(`MCP 错误: ${String(errObj.message ?? "未知错误")}`));
      } else {
        entry.resolve(r["result"]);
      }
    });

    this.child.on("exit", (code) => {
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = undefined;
      }
      this.failAllPending(new Error(`MCP 服务进程已退出 (code=${String(code)})`));
    });
    this.child.on("error", (err) => {
      this.failAllPending(new Error(`MCP 进程启动失败: ${err.message}`));
    });
  }

  private failAllPending(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  request(method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("MCP 连接已关闭"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("MCP 请求已取消"));
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求 '${method}' 超时 (${this.timeoutMs}ms)`));
      }, this.timeoutMs);

      const onAbort = (): void => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`MCP 请求 '${method}' 已取消`));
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

      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    }
  }

  close(): void {
    this.failAllPending(new Error("MCP 连接已主动关闭"));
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

function parseServerConfig(raw: unknown, indexLabel: string): McpServerConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`mcp-client ${indexLabel} 配置必须是对象`);
  }
  const r = raw as Record<string, unknown>;
  const serverName = r["serverName"];
  const command = r["command"];
  const args = r["args"];
  const timeoutMs =
    typeof r["timeoutMs"] === "number" && r["timeoutMs"] > 0 ? r["timeoutMs"] : 5_000;

  if (typeof serverName !== "string" || !serverName.trim() || typeof command !== "string" || !Array.isArray(args)) {
    throw new Error(`mcp-client ${indexLabel} 配置必须包含非空 serverName、command 与 args 数组`);
  }
  if (!args.every((a) => typeof a === "string")) {
    throw new Error(`mcp-client ${indexLabel} args 必须是字符串数组`);
  }

  return { serverName: serverName.trim(), command, args, timeoutMs };
}

export function createMcpClientPlugin(): PluginDefinition<McpClientConfig> {
  return {
    id: "mcp-client",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): McpClientConfig {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("mcp-client 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const servers: McpServerConfig[] = [];
      if (Array.isArray(r["servers"])) {
        if (r["servers"].length === 0) {
          throw new Error("mcp-client servers 数组不能为空");
        }
        r["servers"].forEach((item, idx) => {
          servers.push(parseServerConfig(item, `servers[${idx}]`));
        });
      } else {
        servers.push(parseServerConfig(raw, "单服务"));
      }

      const seenNames = new Set<string>();
      for (const s of servers) {
        if (seenNames.has(s.serverName)) {
          throw new Error(`mcp-client 配置存在重复的 serverName: '${s.serverName}'`);
        }
        seenNames.add(s.serverName);
      }

      return { servers };
    },

    async activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);

      for (const server of config.servers) {
        const conn = new StdioMcpConnection(server.command, server.args, server.timeoutMs, (msg) => {
          ctx.logger.warn(`[MCP:${server.serverName}] stderr: ${msg}`);
        });
        ctx.onDispose(() => {
          conn.close();
        });

        await conn.request(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "LinCode", version: APP_VERSION }
          },
          ctx.signal
        );
        conn.notify("notifications/initialized", {});

        const listResult = (await conn.request("tools/list", {}, ctx.signal)) as {
          tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }>;
        };

        const tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
        for (const remote of tools) {
          if (typeof remote.name !== "string") continue;
          const remoteName = remote.name;
          const localName = `mcp_${server.serverName}__${remoteName}`;
          const schema: JsonSchemaObject =
            typeof remote.inputSchema === "object" && remote.inputSchema !== null
              ? (remote.inputSchema as JsonSchemaObject)
              : { type: "object", properties: {}, required: [] };

          const unregister = registry.register({
            name: localName,
            description:
              typeof remote.description === "string"
                ? `[MCP:${server.serverName}] ${remote.description}`
                : `MCP 工具 ${remoteName}`,
            parameters: schema,
            async execute(args, signal) {
              const callRes = (await conn.request(
                "tools/call",
                { name: remoteName, arguments: args },
                signal
              )) as {
                content?: Array<{ type?: string; text?: string }>;
                isError?: boolean;
              };
              const texts = (callRes?.content ?? [])
                .filter((c) => c.type === "text" && typeof c.text === "string")
                .map((c) => c.text!);
              const output = texts.join("\n");
              if (callRes?.isError === true) {
                throw new Error(output || `MCP 工具 '${remoteName}' 返回错误 (isError=true)`);
              }
              return output || "(无文本输出)";
            }
          });

          ctx.onDispose(unregister);
        }
      }
    }
  };
}
