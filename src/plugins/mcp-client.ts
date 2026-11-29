/**
 * LinCode - P8-2 本地 MCP Stdio 客户端插件 (mcp-client)
 *
 * 通过标准 JSON-RPC 2.0 over stdio 连接本地 MCP 服务，
 * 将发现的远程工具映射为内部 ToolDefinition 并注册到 ToolRegistry，
 * 因此同样受 PolicyService / ApprovalPort 统一策略管控。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import type { JsonSchemaObject } from "../contracts/tool.ts";

export interface McpClientConfig {
  serverName: string;
  command: string;
  args: string[];
  timeoutMs: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class StdioMcpConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private readonly timeoutMs: number;

  constructor(command: string, args: string[], timeoutMs: number) {
    this.timeoutMs = timeoutMs;
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });

    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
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
    if (!this.child.killed) {
      this.child.kill();
    }
  }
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
      const serverName = r["serverName"];
      const command = r["command"];
      const args = r["args"];
      const timeoutMs = typeof r["timeoutMs"] === "number" && r["timeoutMs"] > 0 ? r["timeoutMs"] : 5_000;

      if (typeof serverName !== "string" || typeof command !== "string" || !Array.isArray(args)) {
        throw new Error("mcp-client 配置必须包含 serverName、command 与 args 数组");
      }
      if (!args.every((a) => typeof a === "string")) {
        throw new Error("mcp-client args 必须是字符串数组");
      }

      return { serverName, command, args, timeoutMs };
    },

    async activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);
      const conn = new StdioMcpConnection(config.command, config.args, config.timeoutMs);
      ctx.onDispose(() => {
        conn.close();
      });

      await conn.request(
        "initialize",
        {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "LinCode", version: "1.0.0" }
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
        const localName = `mcp_${config.serverName}__${remoteName}`;
        const schema: JsonSchemaObject =
          typeof remote.inputSchema === "object" && remote.inputSchema !== null
            ? (remote.inputSchema as JsonSchemaObject)
            : { type: "object", properties: {}, required: [] };

        const unregister = registry.register({
          name: localName,
          description:
            typeof remote.description === "string"
              ? `[MCP:${config.serverName}] ${remote.description}`
              : `MCP 工具 ${remoteName}`,
          parameters: schema,
          async execute(args, signal) {
            const callRes = (await conn.request(
              "tools/call",
              { name: remoteName, arguments: args },
              signal
            )) as { content?: Array<{ type?: string; text?: string }> };
            const texts = (callRes?.content ?? [])
              .filter((c) => c.type === "text" && typeof c.text === "string")
              .map((c) => c.text!);
            return texts.join("\n") || "(无文本输出)";
          }
        });

        ctx.onDispose(unregister);
      }
    }
  };
}
