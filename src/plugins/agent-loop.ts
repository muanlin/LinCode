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
  ModeServiceKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../contracts/services.ts";
import type { ModelRequest, ModelResponse, ModelUsage } from "../contracts/model.ts";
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
    optionalRequires: [ModeServiceKey],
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
      const modeService = ctx.getOptional(ModeServiceKey);

      const PLAN_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Plan 模式（只读分析与规划）：仅可执行只读检索与契约查询工具，" +
        "禁止修改文件、插件或执行终端命令。如需实施修改，请提示用户按 Tab 或执行 /build 切换到 Build 模式。";

      const BUILD_MODE_SYSTEM_PROMPT =
        "当前处于 LinCode Build 模式：允许修改工作区代码、新建/修改本地插件、更新 configs/*.json、" +
        "修改客户端代码以及通过 run_command 执行受控终端命令（如 npm run typecheck / npm test）。" +
        "构建或修改插件时必须严格遵守 LinCode 插件契约（参考 docs/PLUGIN_BUILDING_GUIDE.md 与 src/sdk.ts，" +
        "原生插件需声明 id/version/apiVersion/requires/provides/activate 并通过 ctx.onDispose 登记清理；" +
        "DSH 风格插件需导出 name/inject/apply 并使用 ctx.effect）。可优先调用 inspect_plugin_contracts 或 scaffold_plugin。";

      ctx.provide(AgentRunnerKey, {
        async runTurn(userInput: string, signal?: AbortSignal): Promise<AgentTurnResult> {
          const trimmed = userInput.trim();
          if (trimmed === "") {
            throw new Error("用户输入不能为空");
          }

          session.append({ role: "user", content: trimmed });
          await ctx.emit("agent:turn:start", { userInput: trimmed });

          let steps = 0;
          let toolCallsExecuted = 0;
          let totalPromptTokens = 0;
          let totalCompletionTokens = 0;
          let hasUsage = false;

          const finishTurn = async (result: AgentTurnResult): Promise<AgentTurnResult> => {
            const usage: ModelUsage | undefined = hasUsage
              ? {
                  promptTokens: totalPromptTokens,
                  completionTokens: totalCompletionTokens,
                  totalTokens: totalPromptTokens + totalCompletionTokens
                }
              : undefined;
            await ctx.emit("agent:turn:end", {
              status: result.status,
              steps: result.steps,
              toolCallsExecuted: result.toolCallsExecuted,
              usage
            });
            return result;
          };

          const runModelStep = async (req: ModelRequest, step: number): Promise<ModelResponse> => {
            if (typeof model.completeStream === "function") {
              let finalResponse: ModelResponse | undefined;
              for await (const ev of model.completeStream(req)) {
                if (ev.type === "text_delta") {
                  await ctx.emit("agent:text:delta", { delta: ev.delta, step });
                } else if (ev.type === "done") {
                  finalResponse = ev.response;
                }
              }
              if (!finalResponse) {
                throw new Error("模型流式响应未返回完成事件");
              }
              return finalResponse;
            }
            const res = await model.complete(req);
            if (res.content.length > 0) {
              await ctx.emit("agent:text:delta", { delta: res.content, step });
            }
            return res;
          };

          while (steps < config.maxSteps) {
            if (signal?.aborted || ctx.signal.aborted) {
              return finishTurn({ status: "cancelled", reply: "", steps, toolCallsExecuted });
            }

            steps += 1;
            await ctx.emit("agent:step:start", { step: steps });
            const baseMessages = contextBuilder.buildMessages(session.getHistory());
            const mode = modeService?.getMode();
            const modePrompt =
              mode === "build"
                ? BUILD_MODE_SYSTEM_PROMPT
                : mode === "plan"
                  ? PLAN_MODE_SYSTEM_PROMPT
                  : undefined;
            const messages = modePrompt
              ? [{ role: "system" as const, content: modePrompt }, ...baseMessages]
              : baseMessages;
            const response = await runModelStep(
              {
                messages,
                tools: registry.listSpecs(),
                signal
              },
              steps
            );

            if (response.usage) {
              hasUsage = true;
              totalPromptTokens += response.usage.promptTokens;
              totalCompletionTokens += response.usage.completionTokens;
            }

            session.append({
              role: "assistant",
              content: response.content,
              toolCalls: response.toolCalls
            });

            if (!response.toolCalls || response.toolCalls.length === 0) {
              return finishTurn({
                status: "completed",
                reply: response.content,
                steps,
                toolCallsExecuted
              });
            }

            let hitBudget = false;
            for (const call of response.toolCalls) {
              if (signal?.aborted || ctx.signal.aborted) {
                session.append({
                  role: "tool",
                  toolCallId: call.id,
                  content: "错误: 执行已取消"
                });
                return finishTurn({ status: "cancelled", reply: "", steps, toolCallsExecuted });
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
              await ctx.emit("agent:tool:start", {
                callId: call.id,
                name: call.name,
                rawArguments: call.rawArguments
              });
              const result = await executor.execute(call, signal);
              await ctx.emit("agent:tool:end", {
                callId: result.callId,
                name: result.toolName,
                ok: result.ok,
                outputPreview: result.output.slice(0, 120),
                fullOutput: result.output
              });
              session.append({
                role: "tool",
                toolCallId: result.callId,
                content: result.output
              });
            }

            if (hitBudget) {
              return finishTurn({
                status: "budget_exhausted",
                reply: `已达到单轮工具调用上限 (${config.maxToolCalls} 次)，停止继续执行。`,
                steps,
                toolCallsExecuted
              });
            }
          }

          return finishTurn({
            status: "budget_exhausted",
            reply: `已达到单轮最大推理步数上限 (${config.maxSteps} 步)，停止继续执行。`,
            steps,
            toolCallsExecuted
          });
        }
      });
    }
  };
}
