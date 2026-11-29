/**
 * LinCode - Agent 循环插件 (agent-loop)
 *
 * 仅依赖契约 (ModelProviderKey, ToolRegistryKey, ToolExecutorKey, SessionServiceKey)，
 * 绝不导入具体模型、工具或存储实现。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  ContextBuilderKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../contracts/services.ts";
import type { AgentTurnResult } from "../loop/agent-loop.ts";

export interface AgentLoopPluginConfig {
  maxSteps: number;
  maxToolCalls: number;
}

export function createAgentLoopPlugin(): PluginDefinition<AgentLoopPluginConfig> {
  return {
    id: "agent-loop",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [
      ModelProviderKey,
      ToolRegistryKey,
      ToolExecutorKey,
      SessionServiceKey,
      ContextBuilderKey
    ],
    provides: [AgentRunnerKey],

    validateConfig(raw: unknown): AgentLoopPluginConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const maxSteps =
        typeof r["maxSteps"] === "number" && r["maxSteps"] > 0 ? r["maxSteps"] : 8;
      const maxToolCalls =
        typeof r["maxToolCalls"] === "number" && r["maxToolCalls"] > 0 ? r["maxToolCalls"] : 16;
      return { maxSteps, maxToolCalls };
    },

    activate(ctx, config) {
      const model = ctx.get(ModelProviderKey);
      const registry = ctx.get(ToolRegistryKey);
      const executor = ctx.get(ToolExecutorKey);
      const session = ctx.get(SessionServiceKey);
      const contextBuilder = ctx.get(ContextBuilderKey);

      ctx.provide(AgentRunnerKey, {
        async runTurn(userInput: string, signal?: AbortSignal): Promise<AgentTurnResult> {
          const trimmed = userInput.trim();
          if (trimmed === "") {
            throw new Error("用户输入不能为空");
          }

          session.append({ role: "user", content: trimmed });

          let steps = 0;
          let toolCallsExecuted = 0;

          while (steps < config.maxSteps) {
            if (signal?.aborted || ctx.signal.aborted) {
              return { status: "cancelled", reply: "", steps, toolCallsExecuted };
            }

            steps += 1;
            const response = await model.complete({
              messages: contextBuilder.buildMessages(session.getHistory()),
              tools: registry.listSpecs(),
              signal
            });

            session.append({
              role: "assistant",
              content: response.content,
              toolCalls: response.toolCalls
            });

            if (!response.toolCalls || response.toolCalls.length === 0) {
              return {
                status: "completed",
                reply: response.content,
                steps,
                toolCallsExecuted
              };
            }

            let hitBudget = false;
            for (const call of response.toolCalls) {
              if (signal?.aborted || ctx.signal.aborted) {
                session.append({
                  role: "tool",
                  toolCallId: call.id,
                  content: "错误: 执行已取消"
                });
                return { status: "cancelled", reply: "", steps, toolCallsExecuted };
              }

              if (toolCallsExecuted >= config.maxToolCalls) {
                hitBudget = true;
                session.append({
                  role: "tool",
                  toolCallId: call.id,
                  content: `错误: 已超出单轮最大工具调用次数 (${config.maxToolCalls})`
                });
                continue;
              }

              toolCallsExecuted += 1;
              await ctx.emit("agent:tool:start", { callId: call.id, name: call.name });
              const result = await executor.execute(call, signal);
              await ctx.emit("agent:tool:end", {
                callId: result.callId,
                name: result.toolName,
                ok: result.ok
              });
              session.append({
                role: "tool",
                toolCallId: result.callId,
                content: result.output
              });
            }

            if (hitBudget) {
              return {
                status: "budget_exhausted",
                reply: `已达到单轮工具调用上限 (${config.maxToolCalls} 次)，停止继续执行。`,
                steps,
                toolCallsExecuted
              };
            }
          }

          return {
            status: "budget_exhausted",
            reply: `已达到单轮最大推理步数上限 (${config.maxSteps} 步)，停止继续执行。`,
            steps,
            toolCallsExecuted
          };
        }
      });
    }
  };
}
