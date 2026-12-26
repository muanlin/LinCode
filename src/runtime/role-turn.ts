import type { ChatMessage, ModelProvider, ModelUsage } from "../contracts/model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../contracts/tool.ts";
import { addModelUsage } from "./model-usage.ts";
import { tryStrictToolCallSignature } from "./tool-signature.ts";

export interface RoleTurnOptions {
  readonly model: ModelProvider;
  readonly commonPrefix: string;
  readonly rolePrompt: string;
  readonly task: string;
  readonly taskParts?: ChatMessage["parts"];
  readonly reasoningEffort?: import("../contracts/model.ts").ModelRequest["reasoningEffort"];
  readonly tools: readonly ToolDefinition[];
  readonly execute: (call: ToolCall, signal: AbortSignal) => Promise<ToolResult>;
  readonly signal: AbortSignal;
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly history?: readonly ChatMessage[] | undefined;
  /** 对动态查询可由调用方关闭历史复用，保留原有角色上下文。 */
  readonly reuseToolResult?: (call: ToolCall, output: string) => boolean;
}

export interface RoleTurnResult {
  readonly timing?: { durationMs: number; toolMs: number; reused: number };
  readonly reply: string;
  readonly history: ChatMessage[];
  readonly usage?: ModelUsage | undefined;
}

async function abortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return work(); }), aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** 独立角色回合。工具执行必须由宿主注入受策略约束的执行器。 */
export async function runRoleTurn(options: RoleTurnOptions): Promise<RoleTurnResult> {
  const { model, commonPrefix, rolePrompt, task, tools, execute, signal, maxSteps, maxToolCalls } = options;
  signal.throwIfAborted();
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1 || !Number.isSafeInteger(maxToolCalls) || maxToolCalls < 0) {
    throw new RangeError("角色回合预算必须是有效整数");
  }
  if (!commonPrefix.trim() || !rolePrompt.trim() || !task.trim()) throw new Error("角色回合提示和任务不能为空");
  const names = new Set<string>();
  for (const tool of tools) {
    if (!tool.name.trim() || tool.name !== tool.name.trim() || names.has(tool.name)) throw new Error("工具名称为空或重复");
    names.add(tool.name);
  }
  const started = Date.now();
  let toolMs = 0;
  const history: ChatMessage[] = [];
  const ids = new Set<string>();
  const signatureOutputs = new Map<string, string>();
  const callIdToSig = new Map<string, string>();
  let pending = new Set<string>();
  for (const message of options.history ?? []) {
    if (message.role === "system" || !["user", "assistant", "tool"].includes(message.role)) {
      throw new Error("角色续跑历史不能包含系统消息");
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !pending.delete(message.toolCallId)) throw new Error("角色续跑历史工具结果不匹配");
      const sig = callIdToSig.get(message.toolCallId);
      if (message.toolOutcome?.stateChanged) signatureOutputs.clear();
      else if (sig && message.toolExecuted !== false && message.toolStatus !== "error" && message.toolStatus !== "cancelled" &&
          (!message.toolOutcome || message.toolOutcome.status === "succeeded")) signatureOutputs.set(sig, message.content);
    } else {
      if (pending.size) throw new Error("角色续跑历史缺少工具结果");
      if (message.toolCalls?.length) {
        if (message.role !== "assistant") throw new Error("角色续跑历史工具调用无效");
        pending = new Set();
        for (const call of message.toolCalls) {
          if (!call.id.trim() || !names.has(call.name) || ids.has(call.id)) throw new Error("角色续跑历史工具调用无效");
          const sig = tryStrictToolCallSignature(call);
          if (sig.ok) {
            callIdToSig.set(call.id, sig.signature);
          }
          ids.add(call.id); pending.add(call.id);
        }
      }
    }
    history.push({ ...message });
  }
  if (pending.size) throw new Error("角色续跑历史缺少工具结果");
  history.push({ role: "user", content: task, ...(options.taskParts?.length ? { parts: options.taskParts } : {}) });
  const prefix: ChatMessage[] = [{ role: "system", content: commonPrefix }, { role: "system", content: rolePrompt }];
  const specs = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
  let callsExecuted = 0;
  let duplicateHits = 0;
  const MAX_DUPLICATE_REUSES = 6;
  let usage: ModelUsage | undefined;
  let unknownCached = false;
  for (let step = 0; step < maxSteps; step += 1) {
    const response = await abortable(() => model.complete({ messages: [...prefix, ...history], tools: specs, restrictTools: true, signal,
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}) }), signal);
    signal.throwIfAborted();
    if (response.usage) {
      unknownCached ||= response.usage.cachedPromptTokens === undefined;
      usage = addModelUsage(usage, response.usage);
      if (unknownCached && usage) delete usage.cachedPromptTokens;
    } else {
      unknownCached = true;
      if (usage) delete usage.cachedPromptTokens;
    }
    if (response.finishReason === "length") throw new Error("角色回合模型输出达到长度上限");
    const calls = response.toolCalls ?? [];
    if (!calls.length) {
      if (response.finishReason === "tool_calls" || !response.content.trim()) throw new Error("角色回合返回空白结果");
      history.push({ role: "assistant", content: response.content,
        ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}) });
      return { reply: response.content, history, timing: { durationMs: Date.now() - started, toolMs, reused: duplicateHits }, ...(usage ? { usage } : {}) };
    }
    if (callsExecuted + calls.length > maxToolCalls || step + 1 >= maxSteps) throw new Error("角色回合预算耗尽");
    // 整批预检白名单与调用标识，避免前面的工具已执行后才发现后续调用越权。
    const batchIds = new Set<string>();
    for (const call of calls) {
      if (batchIds.has(call.id) || !call.id.trim() || !names.has(call.name) || ids.has(call.id)) {
        throw new Error("工具不在白名单或调用标识重复: " + call.name);
      }
      batchIds.add(call.id);
    }
    for (const call of calls) ids.add(call.id);
    history.push({ role: "assistant", content: response.content, toolCalls: calls,
      ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}) });
    for (const call of calls) {
      signal.throwIfAborted();
      const sig = tryStrictToolCallSignature(call);
      if (!sig.ok) {
        history.push({ role: "tool",
          content: JSON.stringify({ ok: false, error: sig.error + "，请修正参数 JSON 格式后继续。" }),
          toolCallId: call.id, toolName: call.name, toolExecuted: false, toolStatus: "error" });
        continue;
      }
      const cached = signatureOutputs.get(sig.signature);
      if (cached !== undefined && (options.reuseToolResult?.(call, cached) ?? true)) {
        duplicateHits += 1;
        const content = duplicateHits <= MAX_DUPLICATE_REUSES
          ? (() => {
            const preview = cached !== undefined
              ? (cached.length > 4000 ? cached.slice(0, 4000) + "\n...[已截断，完整结果见上文历史]" : cached)
              : undefined;
            return JSON.stringify({
              ok: true,
              reusedFromHistory: true,
              note: "本角色历史中已使用完全相同参数调用过 " + call.name + "，已直接复用既有结果（未重复执行）。请基于该结果继续完成当前任务，不要再次以相同参数调用。",
              ...(preview !== undefined ? { result: preview } : {})
            });
          })()
          : JSON.stringify({
            ok: false,
            error: "已多次重复相同参数调用 " + call.name + "，停止复用。请立即依据已有结果输出最终 JSON 或报告阻碍。"
          });
        history.push({ role: "tool", content, toolCallId: call.id, toolName: call.name, toolExecuted: false, toolStatus: "completed" });
        continue;
      }
      callsExecuted += 1;
      const start = Date.now();
      const result = await abortable(() => execute(call, signal), signal);
      const outcome = result.outcome;
      const failed = !result.ok || (outcome !== undefined && outcome.status !== "succeeded");
      const correctable = outcome?.status === "failed" && outcome.retryAdvice === "correct-input" &&
        outcome.category !== "policy" && outcome.stateChanged !== true;
      // 纯查询抛错也会收到宿主的 unknown。保留失败回执供角色改查，不重放，也不缓存。
      const queryError = !result.ok && result.executed === true && outcome?.category === "execution" &&
        outcome.status === "unknown" && outcome.retryAdvice === "verify-first" && outcome.stateChanged !== true &&
        tools.some(tool => tool.name === call.name && tool.metadata?.readOnly === true);
      if (result.callId !== call.id || result.toolName !== call.name || outcome?.stopToolCalls ||
          (failed && !correctable && !queryError)) {
        throw new Error("角色工具执行失败或被策略阻止: " + call.name);
      }
      const end = Date.now();
      toolMs += end - start;
      if (outcome?.stateChanged) signatureOutputs.clear();
      if (!failed && result.executed !== false && !outcome?.stateChanged) signatureOutputs.set(sig.signature, result.output);
      history.push({ role: "tool", content: result.output, toolCallId: call.id, toolName: call.name,
        toolStatus: failed ? "error" : "completed", toolExecuted: result.executed ?? true, toolOutcome: outcome, time: { start, end }, ...(result.contentParts ? { parts: result.contentParts } : {}) });
    }
  }
  throw new Error("角色回合预算耗尽");
}
