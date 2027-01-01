/**
 * LinCode - Agent Client Protocol (ACP) Stdio JSON-RPC 2.0 服务端
 *
 * 供支持 ACP 的编辑器（Zed / VS Code / JetBrains 等）通过 `lincode acp` 或 `lincode.exe acp` 直接接入：
 * - 传输协议：基于 stdin/stdout 的 NDJSON (newline-delimited JSON-RPC 2.0)；
 * - 支持核心方法：
 *   - `initialize`：协商协议版本与服务端能力；
 *   - `session/new`：创建或绑定会话并返回 `sessionId`；
 *   - `session/prompt`：执行一轮 Agent 推理，通过 `session/update` 通知实时流式推送文本、思考与工具状态；
 *   - `session/cancel`：中止当前正在运行的会话回合。
 */

import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { APP_VERSION } from "../version.ts";
import { PLUGIN_API_VERSION } from "../contracts/plugin.ts";
import { AgentRunnerKey, SessionServiceKey } from "../contracts/services.ts";
import type { PluginRuntime } from "../runtime/plugin-runtime.ts";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface AcpServerOptions {
  readonly runtime: PluginRuntime;
  readonly input?: Readable | undefined;
  readonly output?: Writable | undefined;
}

function extractPromptText(params: unknown): string {
  if (!params || typeof params !== "object") {
    return "";
  }
  const obj = params as Record<string, unknown>;
  if (typeof obj["prompt"] === "string") {
    return obj["prompt"].trim();
  }
  if (Array.isArray(obj["prompt"])) {
    const parts: string[] = [];
    for (const block of obj["prompt"]) {
      if (typeof block === "string") {
        parts.push(block);
      } else if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (typeof rec["text"] === "string") {
          parts.push(rec["text"]);
        }
      }
    }
    return parts.join("\n").trim();
  }
  if (typeof obj["text"] === "string") {
    return obj["text"].trim();
  }
  return "";
}

/**
 * 启动 ACP JSON-RPC 2.0 Stdio 服务端，直到输入流关闭或进程退出。
 */
export async function runAcpStdioServer(options: AcpServerOptions): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const runner = options.runtime.getService(AgentRunnerKey);
  const session = options.runtime.getService(SessionServiceKey);

  let activeSessionId = session.getSessionId?.() ?? `acp-${Date.now().toString(36)}`;
  let activeAbort: AbortController | undefined;
  let activePromptPromise: Promise<void> | undefined;

  const send = (payload: Record<string, unknown>): void => {
    output.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  };

  const sendResult = (id: string | number | null | undefined, result: unknown): void => {
    if (id === undefined) return;
    send({ id, result });
  };

  const sendError = (
    id: string | number | null | undefined,
    code: number,
    message: string
  ): void => {
    if (id === undefined) return;
    send({ id, error: { code, message } });
  };

  const sendUpdate = (sessionId: string, update: Record<string, unknown>): void => {
    send({
      method: "session/update",
      params: { sessionId, update }
    });
  };

  // 通过轻量观察者插件订阅运行时流式事件，转发为标准 ACP session/update 通知
  await options.runtime.mount({
    id: `acp-observer-${Date.now().toString(36)}`,
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    activate(ctx) {
      ctx.on<{ delta?: string }>("agent:text:delta", (ev) => {
        if (ev.delta) {
          sendUpdate(activeSessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: ev.delta }
          });
        }
      });
      ctx.on<{ delta?: string }>("agent:reasoning:delta", (ev) => {
        if (ev.delta) {
          sendUpdate(activeSessionId, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: ev.delta }
          });
        }
      });
      ctx.on<{ callId?: string; name?: string; rawArguments?: string }>("agent:tool:start", (ev) => {
        sendUpdate(activeSessionId, {
          sessionUpdate: "tool_call",
          toolCallId: ev.callId ?? "tool",
          title: ev.name ?? "tool",
          status: "in_progress",
          rawInput: ev.rawArguments
        });
      });
      ctx.on<{ callId?: string; name?: string; ok?: boolean; outputPreview?: string }>(
        "agent:tool:end",
        (ev) => {
          sendUpdate(activeSessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: ev.callId ?? "tool",
            status: ev.ok === false ? "failed" : "completed",
            rawOutput: ev.outputPreview
          });
        }
      );
    }
  });

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const method = req.method;
    if (!method) {
      sendError(req.id, -32600, "Invalid Request: missing method");
      return;
    }

    if (method === "initialize") {
      sendResult(req.id, {
        protocolVersion: 1,
        agentInfo: {
          name: "LinCode",
          version: APP_VERSION
        },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: true
          }
        }
      });
      return;
    }

    if (method === "session/new") {
      const nextId = `acp-${Date.now().toString(36)}`;
      if (session.switchSession) {
        await session.switchSession(nextId);
      } else {
        session.clear();
      }
      activeSessionId = session.getSessionId?.() ?? nextId;
      sendResult(req.id, { sessionId: activeSessionId });
      return;
    }

    if (method === "session/cancel") {
      activeAbort?.abort();
      sendResult(req.id, { cancelled: true });
      return;
    }

    if (method === "session/prompt") {
      if (activeAbort) {
        sendError(req.id, -32001, "Another prompt is already running");
        return;
      }
      const promptText = extractPromptText(req.params);
      if (!promptText) {
        sendError(req.id, -32602, "Invalid params: empty prompt");
        return;
      }
      const controller = new AbortController();
      activeAbort = controller;
      let run: Promise<void> | undefined;
      run = (async (): Promise<void> => {
        try {
          await runner.runTurn(promptText, controller.signal);
          sendResult(req.id, {
            stopReason: controller.signal.aborted ? "cancelled" : "end_turn"
          });
        } catch (err: unknown) {
          if (controller.signal.aborted) {
            sendResult(req.id, { stopReason: "cancelled" });
          } else {
            sendError(req.id, -32000, err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (activeAbort === controller) {
            activeAbort = undefined;
          }
          if (activePromptPromise === run) {
            activePromptPromise = undefined;
          }
        }
      })();
      activePromptPromise = run;
      return;
    }

    sendError(req.id, -32601, `Method not found: ${method}`);
  };

  const rl = createInterface({ input, crlfDelay: Infinity });
  let streamEndedNormally = false;
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        sendError(null, -32700, "Parse error");
        continue;
      }
      await handleRequest(parsed);
    }
    streamEndedNormally = true;
    // 输入流正常关闭时等待进行中的 prompt 结算完，避免提前 abort 丢弃响应与更新事件
    if (activePromptPromise) {
      await activePromptPromise;
    }
  } finally {
    if (!streamEndedNormally) {
      activeAbort?.abort();
    }
    rl.close();
    await options.runtime.shutdown();
  }
}
