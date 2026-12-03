/**
 * LinCode - P3 最小 Agent 循环 (Model -> Tool -> Model)
 *
 * 职责：
 * 1. 管理单轮 turn 的状态推进与步数/工具调用预算
 * 2. 统一拦截并校验工具参数，将任何执行失败转为结构化 ToolResult 回填给模型
 * 3. 保证每个被接受的 toolCallId 都有对应的 tool 结果消息，避免破坏对话协议
 */

import type { ChatMessage, ModelProvider, ModelToolSpec, ModelUsage } from "../contracts/model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../contracts/tool.ts";

export interface AgentLoopOptions {
  maxSteps?: number | undefined;
  maxToolCalls?: number | undefined;
  toolTimeoutMs?: number | undefined;
}

export interface AgentTurnResult {
  status: "completed" | "budget_exhausted" | "cancelled";
  reply: string;
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
}

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_TOOL_CALLS = 16;
const DEFAULT_TOOL_TIMEOUT_MS = 10_000;

function parseToolArguments(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("工具参数不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("工具参数根节点必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

async function executeWithTimeout(
  tool: ToolDefinition,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  return new Promise<string>((resolve, reject) => {
    if (combinedSignal.aborted) {
      reject(
        new Error(timeoutSignal.aborted ? `工具执行超时 (${timeoutMs}ms)` : "工具执行已取消")
      );
      return;
    }

    const onAbort = (): void => {
      reject(
        new Error(timeoutSignal.aborted ? `工具执行超时 (${timeoutMs}ms)` : "工具执行已取消")
      );
    };
    combinedSignal.addEventListener("abort", onAbort, { once: true });

    tool.execute(args, combinedSignal).then(
      (res) => {
        combinedSignal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      (err: unknown) => {
        combinedSignal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

async function executeSingleTool(
  toolMap: ReadonlyMap<string, ToolDefinition>,
  call: ToolCall,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<ToolResult> {
  const tool = toolMap.get(call.name);
  if (!tool) {
    return {
      callId: call.id,
      toolName: call.name,
      ok: false,
      output: `错误: 未知工具 '${call.name}'`
    };
  }

  try {
    const args = parseToolArguments(call.rawArguments);
    const output = await executeWithTimeout(tool, args, timeoutMs, signal);
    return {
      callId: call.id,
      toolName: call.name,
      ok: true,
      output
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      callId: call.id,
      toolName: call.name,
      ok: false,
      output: `错误: ${msg}`
    };
  }
}

export async function runAgentTurn(
  provider: ModelProvider,
  tools: readonly ToolDefinition[],
  history: ChatMessage[],
  userInput: string,
  options: AgentLoopOptions = {},
  signal?: AbortSignal
): Promise<AgentTurnResult> {
  const trimmed = userInput.trim();
  if (trimmed === "") {
    throw new Error("用户输入不能为空");
  }

  const maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxToolCalls = options.maxToolCalls ?? DEFAULT_MAX_TOOL_CALLS;
  const toolTimeoutMs = options.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;

  const toolMap = new Map<string, ToolDefinition>();
  const toolSpecs: ModelToolSpec[] = [];
  for (const t of tools) {
    if (toolMap.has(t.name)) {
      throw new Error(`工具名称冲突: '${t.name}' 被重复注册`);
    }
    toolMap.set(t.name, t);
    toolSpecs.push({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    });
  }

  history.push({ role: "user", content: trimmed });

  let steps = 0;
  let toolCallsExecuted = 0;

  while (steps < maxSteps) {
    if (signal?.aborted) {
      return {
        status: "cancelled",
        reply: "",
        steps,
        toolCallsExecuted
      };
    }

    steps += 1;
    const response = await provider.complete({
      messages: history,
      tools: toolSpecs,
      signal
    });

    history.push({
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

    const toolCalls = response.toolCalls;
    const appendCancelledResults = (startIndex: number): void => {
      for (let i = startIndex; i < toolCalls.length; i += 1) {
        const pending = toolCalls[i]!;
        history.push({
          role: "tool",
          toolCallId: pending.id,
          content: "错误: 执行已取消"
        });
      }
    };

    let hitCallBudget = false;
    for (let callIndex = 0; callIndex < toolCalls.length; callIndex += 1) {
      const call = toolCalls[callIndex]!;
      if (signal?.aborted) {
        appendCancelledResults(callIndex);
        return {
          status: "cancelled",
          reply: "",
          steps,
          toolCallsExecuted
        };
      }

      if (toolCallsExecuted >= maxToolCalls) {
        hitCallBudget = true;
        history.push({
          role: "tool",
          toolCallId: call.id,
          content: `错误: 已超出单轮最大工具调用次数 (${maxToolCalls})`
        });
        continue;
      }

      toolCallsExecuted += 1;
      const result = await executeSingleTool(toolMap, call, toolTimeoutMs, signal);
      history.push({
        role: "tool",
        toolCallId: result.callId,
        content: result.output
      });
    }

    if (hitCallBudget) {
      return {
        status: "budget_exhausted",
        reply: `已达到单轮工具调用上限 (${maxToolCalls} 次)，停止继续执行。`,
        steps,
        toolCallsExecuted
      };
    }
  }

  return {
    status: "budget_exhausted",
    reply: `已达到单轮最大推理步数上限 (${maxSteps} 步)，停止继续执行。`,
    steps,
    toolCallsExecuted
  };
}
