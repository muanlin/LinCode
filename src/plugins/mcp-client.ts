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
import {
  CommandRegistryKey,
  DialogServiceKey,
  ToolRegistryKey,
  type DialogOption
} from "../contracts/services.ts";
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
    optionalRequires: [CommandRegistryKey, DialogServiceKey],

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
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);

      interface McpResourceEntry {
        serverName: string;
        uri: string;
        name: string;
        description?: string | undefined;
        mimeType?: string | undefined;
        conn: StdioMcpConnection;
      }

      interface McpPromptArg {
        name: string;
        description?: string | undefined;
        required?: boolean | undefined;
      }

      interface McpPromptEntry {
        serverName: string;
        name: string;
        description?: string | undefined;
        arguments: McpPromptArg[];
        conn: StdioMcpConnection;
      }

      const discoveredResources: McpResourceEntry[] = [];
      const discoveredPrompts: McpPromptEntry[] = [];
      const serverSummaries: Array<{ serverName: string; toolCount: number; resourceCount: number; promptCount: number }> = [];

      const formatResourceReadResult = (res: unknown): string => {
        const r = res as { contents?: Array<{ uri?: string; mimeType?: string; text?: string; blob?: string }> };
        const contents = Array.isArray(r?.contents) ? r.contents : [];
        const parts: string[] = [];
        for (const item of contents) {
          if (typeof item.text === "string") {
            parts.push(item.text);
          } else if (typeof item.blob === "string") {
            parts.push(`[binary blob: ${item.mimeType ?? "application/octet-stream"}, ${item.blob.length} base64 chars]`);
          }
        }
        return parts.join("\n\n") || "(资源为空)";
      };

      const formatPromptGetResult = (res: unknown): string => {
        const r = res as {
          description?: string;
          messages?: Array<{ role?: string; content?: { type?: string; text?: string } | Array<{ type?: string; text?: string }> }>;
        };
        const msgs = Array.isArray(r?.messages) ? r.messages : [];
        const lines: string[] = [];
        if (typeof r?.description === "string" && r.description.trim() !== "") {
          lines.push(`# ${r.description}`);
        }
        for (const m of msgs) {
          const role = m.role ?? "user";
          if (Array.isArray(m.content)) {
            const text = m.content
              .filter((c) => c.type === "text" && typeof c.text === "string")
              .map((c) => c.text!)
              .join("\n");
            lines.push(`[${role}] ${text}`);
          } else if (m.content && typeof m.content === "object" && typeof m.content.text === "string") {
            lines.push(`[${role}] ${m.content.text}`);
          }
        }
        return lines.join("\n\n") || "(提示词模板为空)";
      };

      for (const server of config.servers) {
        const conn = new StdioMcpConnection(server.command, server.args, server.timeoutMs, (msg) => {
          ctx.logger.warn(`[MCP:${server.serverName}] stderr: ${msg}`);
        });
        ctx.onDispose(() => {
          conn.close();
        });

        const initResult = (await conn.request(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "LinCode", version: APP_VERSION }
          },
          ctx.signal
        )) as { capabilities?: { resources?: unknown; prompts?: unknown } } | undefined;
        conn.notify("notifications/initialized", {});

        const listResult = (await conn.request("tools/list", {}, ctx.signal)) as {
          tools?: Array<{ name?: unknown; description?: unknown; inputSchema?: unknown }>;
        };

        const tools = Array.isArray(listResult?.tools) ? listResult.tools : [];
        let toolCount = 0;
        for (const remote of tools) {
          if (typeof remote.name !== "string") continue;
          toolCount += 1;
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

        let resourceCount = 0;
        if (initResult?.capabilities?.resources !== undefined) {
          try {
            const resList = (await conn.request("resources/list", {}, ctx.signal)) as {
              resources?: Array<{
                uri?: unknown;
                name?: unknown;
                description?: unknown;
                mimeType?: unknown;
              }>;
            };
            const list = Array.isArray(resList?.resources) ? resList.resources : [];
            for (const item of list) {
              if (typeof item.uri !== "string") continue;
              resourceCount += 1;
              discoveredResources.push({
                serverName: server.serverName,
                uri: item.uri,
                name: typeof item.name === "string" ? item.name : item.uri,
                description: typeof item.description === "string" ? item.description : undefined,
                mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined,
                conn
              });
            }
          } catch (err: unknown) {
            ctx.logger.warn(
              `[MCP:${server.serverName}] resources/list 失败: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }

        let promptCount = 0;
        if (initResult?.capabilities?.prompts !== undefined) {
          try {
            const promptList = (await conn.request("prompts/list", {}, ctx.signal)) as {
              prompts?: Array<{
                name?: unknown;
                description?: unknown;
                arguments?: Array<{ name?: unknown; description?: unknown; required?: unknown }>;
              }>;
            };
            const list = Array.isArray(promptList?.prompts) ? promptList.prompts : [];
            for (const item of list) {
              if (typeof item.name !== "string") continue;
              promptCount += 1;
              const args: McpPromptArg[] = Array.isArray(item.arguments)
                ? item.arguments
                    .filter((a) => typeof a?.name === "string")
                    .map((a) => ({
                      name: a.name as string,
                      description: typeof a.description === "string" ? a.description : undefined,
                      required: typeof a.required === "boolean" ? a.required : undefined
                    }))
                : [];
              discoveredPrompts.push({
                serverName: server.serverName,
                name: item.name,
                description: typeof item.description === "string" ? item.description : undefined,
                arguments: args,
                conn
              });
            }
          } catch (err: unknown) {
            ctx.logger.warn(
              `[MCP:${server.serverName}] prompts/list 失败: ${err instanceof Error ? err.message : String(err)}`
            );
          }
        }

        serverSummaries.push({
          serverName: server.serverName,
          toolCount,
          resourceCount,
          promptCount
        });
      }

      if (discoveredResources.length > 0) {
        ctx.onDispose(
          registry.register({
            name: "mcp_list_resources",
            description: "列举已连接 MCP 服务提供的只读资源 (URI / 名称 / MIME)",
            parameters: {
              type: "object",
              properties: {
                serverName: { type: "string", description: "可选，按 MCP 服务名过滤" }
              },
              required: []
            },
            async execute(args) {
              const filter = typeof args["serverName"] === "string" ? args["serverName"].trim() : "";
              const matched = filter
                ? discoveredResources.filter((r) => r.serverName === filter)
                : discoveredResources;
              return JSON.stringify(
                matched.map((r) => ({
                  serverName: r.serverName,
                  uri: r.uri,
                  name: r.name,
                  ...(r.mimeType ? { mimeType: r.mimeType } : {}),
                  ...(r.description ? { description: r.description } : {})
                })),
                null,
                2
              );
            }
          })
        );

        ctx.onDispose(
          registry.register({
            name: "mcp_read_resource",
            description: "读取指定 MCP 资源 URI 的内容",
            parameters: {
              type: "object",
              properties: {
                uri: { type: "string", description: "目标资源 URI" },
                serverName: { type: "string", description: "可选，指定 MCP 服务名" }
              },
              required: ["uri"]
            },
            async execute(args, signal) {
              const uri = typeof args["uri"] === "string" ? args["uri"].trim() : "";
              const serverName =
                typeof args["serverName"] === "string" ? args["serverName"].trim() : "";
              const entry = discoveredResources.find(
                (r) => r.uri === uri && (serverName === "" || r.serverName === serverName)
              );
              if (!entry) {
                throw new Error(`未找到 MCP 资源 '${uri}'`);
              }
              const res = await entry.conn.request("resources/read", { uri: entry.uri }, signal);
              return formatResourceReadResult(res);
            }
          })
        );
      }

      if (discoveredPrompts.length > 0) {
        ctx.onDispose(
          registry.register({
            name: "mcp_get_prompt",
            description: "获取并展开指定 MCP 服务的 Prompt 模板",
            parameters: {
              type: "object",
              properties: {
                name: { type: "string", description: "Prompt 模板名称" },
                serverName: { type: "string", description: "可选，指定 MCP 服务名" },
                arguments: {
                  type: "object",
                  description: "可选，模板参数键值对"
                }
              },
              required: ["name"]
            },
            async execute(args, signal) {
              const name = typeof args["name"] === "string" ? args["name"].trim() : "";
              const serverName =
                typeof args["serverName"] === "string" ? args["serverName"].trim() : "";
              const entry = discoveredPrompts.find(
                (p) => p.name === name && (serverName === "" || p.serverName === serverName)
              );
              if (!entry) {
                throw new Error(`未找到 MCP Prompt '${name}'`);
              }
              const promptArgs =
                typeof args["arguments"] === "object" && args["arguments"] !== null
                  ? (args["arguments"] as Record<string, string>)
                  : {};
              const res = await entry.conn.request(
                "prompts/get",
                { name: entry.name, arguments: promptArgs },
                signal
              );
              return formatPromptGetResult(res);
            }
          })
        );
      }

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/mcp",
            description: "查看 MCP 资源与提示词",
            usage: "/mcp [resources|prompts|read <uri>|prompt <name>]",
            execute: async ({ args, io }) => {
              const sub = (args[0] ?? "").toLowerCase();

              if (sub === "" && dialog) {
                const items: DialogOption[] = [];
                if (discoveredResources.length > 0) {
                  items.push({ id: "__h_res", label: "Resources", isHeader: true });
                  for (const r of discoveredResources) {
                    items.push({
                      id: `res:${r.serverName}:${r.uri}`,
                      label: r.name,
                      description: r.uri,
                      badge: r.serverName
                    });
                  }
                }
                if (discoveredPrompts.length > 0) {
                  if (items.length > 0) {
                    items.push({ id: "__sp_p", label: "", isHeader: true });
                  }
                  items.push({ id: "__h_prm", label: "Prompts", isHeader: true });
                  for (const p of discoveredPrompts) {
                    items.push({
                      id: `prm:${p.serverName}:${p.name}`,
                      label: p.name,
                      description: p.description ?? "Prompt 模板",
                      badge: p.serverName
                    });
                  }
                }
                if (items.length === 0) {
                  io.info(
                    `已连接 ${serverSummaries.length} 个 MCP 服务（暂无 Resources / Prompts）。`
                  );
                  return;
                }
                dialog.openModal({
                  title: "MCP 资源与提示词",
                  subtitle: `${serverSummaries.length} 个服务 · ${discoveredResources.length} 资源 · ${discoveredPrompts.length} 提示词`,
                  searchable: true,
                  items,
                  footerHint: "↑/↓ 选择 · Enter 查看内容 · Esc 关闭",
                  onSelect: (selected) => {
                    if (selected.isHeader) return;
                    if (selected.id.startsWith("res:")) {
                      const rest = selected.id.slice(4);
                      const sep = rest.indexOf(":");
                      const srv = rest.slice(0, sep);
                      const uri = rest.slice(sep + 1);
                      const entry = discoveredResources.find(
                        (r) => r.serverName === srv && r.uri === uri
                      );
                      if (!entry) return;
                      void entry.conn
                        .request("resources/read", { uri: entry.uri }, ctx.signal)
                        .then((res) => {
                          const lines = formatResourceReadResult(res).split(/\r?\n/);
                          const push = dialog.pushModal ?? dialog.openModal;
                          push({
                            title: entry.name,
                            subtitle: entry.uri,
                            lines
                          });
                        })
                        .catch((err: unknown) => {
                          dialog.updateModal({
                            statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
                          });
                        });
                    } else if (selected.id.startsWith("prm:")) {
                      const rest = selected.id.slice(4);
                      const sep = rest.indexOf(":");
                      const srv = rest.slice(0, sep);
                      const name = rest.slice(sep + 1);
                      const entry = discoveredPrompts.find(
                        (p) => p.serverName === srv && p.name === name
                      );
                      if (!entry) return;
                      void entry.conn
                        .request("prompts/get", { name: entry.name, arguments: {} }, ctx.signal)
                        .then((res) => {
                          const lines = formatPromptGetResult(res).split(/\r?\n/);
                          const push = dialog.pushModal ?? dialog.openModal;
                          push({
                            title: `Prompt: ${entry.name}`,
                            lines
                          });
                        })
                        .catch((err: unknown) => {
                          dialog.updateModal({
                            statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
                          });
                        });
                    }
                  }
                });
                return;
              }

              if (sub === "resources") {
                if (discoveredResources.length === 0) {
                  io.info("当前 MCP 服务未提供任何 Resources。");
                  return;
                }
                for (const r of discoveredResources) {
                  io.raw(`  [${r.serverName}] ${r.uri} (${r.name})`);
                }
                return;
              }

              if (sub === "prompts") {
                if (discoveredPrompts.length === 0) {
                  io.info("当前 MCP 服务未提供任何 Prompts。");
                  return;
                }
                for (const p of discoveredPrompts) {
                  io.raw(`  [${p.serverName}] ${p.name} - ${p.description ?? ""}`);
                }
                return;
              }

              if (sub === "read" && args[1]) {
                const entry = discoveredResources.find((r) => r.uri === args[1]);
                if (!entry) {
                  io.warn(`未找到 MCP 资源 '${args[1]}'`);
                  return;
                }
                const res = await entry.conn.request("resources/read", { uri: entry.uri }, ctx.signal);
                io.raw(formatResourceReadResult(res));
                return;
              }

              if (sub === "prompt" && args[1]) {
                const entry = discoveredPrompts.find((p) => p.name === args[1]);
                if (!entry) {
                  io.warn(`未找到 MCP Prompt '${args[1]}'`);
                  return;
                }
                const kvArgs: Record<string, string> = {};
                for (const token of args.slice(2)) {
                  const eq = token.indexOf("=");
                  if (eq > 0) {
                    kvArgs[token.slice(0, eq)] = token.slice(eq + 1);
                  }
                }
                const res = await entry.conn.request(
                  "prompts/get",
                  { name: entry.name, arguments: kvArgs },
                  ctx.signal
                );
                io.raw(formatPromptGetResult(res));
                return;
              }

              io.info(
                `已连接 ${serverSummaries.length} 个 MCP 服务（${discoveredResources.length} 资源，${discoveredPrompts.length} 提示词）。`
              );
            }
          })
        );
      }
    }
  };
}
