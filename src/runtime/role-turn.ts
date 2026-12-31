import type { ChatMessage, ModelProvider, ModelUsage } from "../contracts/model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../contracts/tool.ts";
import { addModelUsage } from "./model-usage.ts";
import { tryStrictToolCallSignature } from "./tool-signature.ts";
import { ToolRecovery } from "./tool-recovery.ts";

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
  /** 动态查询返回 false。原回执已离开模型窗口时用 inline 恢复正文，无须重新执行。 */
  readonly reuseToolResult?: (call: ToolCall, output: string, sourceCallId: string) => boolean | "inline" | Promise<boolean | "inline">;
  /** 每个进入处理的请求只报告一次。签名可能包含参数，仅用于调用方本地聚合。 */
  readonly onToolAttempt?: (call: ToolCall, event: {
    disposition: "executed" | "rejected" | "reused" | "unknown";
    signature?: string;
    failed: boolean;
    reason?: string;
  }) => void;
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
  const signatureOutputs = new Map<string, { id: string; output: string }>();
  const callIdToSig = new Map<string, string>();
  let pending = new Set<string>();
  for (const message of options.history ?? []) {
    if (message.role === "system" || !["user", "assistant", "tool"].includes(message.role)) {
      throw new Error("角色续跑历史不能包含系统消息");
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !pending.delete(message.toolCallId)) throw new Error("角色续跑历史工具结果不匹配");
      const sig = callIdToSig.get(message.toolCallId);
      if (message.toolOutcome?.stateChanged || message.toolOutcome?.status === "unknown") signatureOutputs.clear();
      else if (sig && message.toolStatus === "error") signatureOutputs.delete(sig);
      else if (sig && message.toolExecuted !== false && message.toolStatus !== "cancelled" &&
          (!message.toolOutcome || message.toolOutcome.status === "succeeded")) signatureOutputs.set(sig, { id: message.toolCallId, output: message.content });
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
  let requests = 0;
  let duplicateHits = 0;
  const recovery = new ToolRecovery();
  let usage: ModelUsage | undefined;
  let unknownCached = false;
  for (let step = 0; step < maxSteps; step += 1) {
    const messages = [...prefix, ...history];
    const hint = recovery.takeHint();
    if (hint) messages.push({ role: "system", content: hint, ephemeral: true });
    const response = await abortable(() => model.complete({ messages, tools: specs, restrictTools: true, signal,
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
    const rejectBatch = (reason: string, from = 0) => {
      for (const call of calls.slice(from)) options.onToolAttempt?.(call, { disposition: "rejected", failed: true, reason });
    };
    if (requests + calls.length > maxToolCalls || step + 1 >= maxSteps) {
      rejectBatch("budget");
      throw new Error("角色回合预算耗尽");
    }
    // 整批预检白名单与调用标识，避免前面的工具已执行后才发现后续调用越权。
    const batchIds = new Set<string>();
    for (const call of calls) {
      if (batchIds.has(call.id) || !call.id.trim() || !names.has(call.name) || ids.has(call.id)) {
        rejectBatch(!names.has(call.name) ? "not-allowed" : "invalid-call-id");
        throw new Error("工具不在白名单或调用标识重复: " + call.name);
      }
      batchIds.add(call.id);
    }
    for (const call of calls) ids.add(call.id);
    history.push({ role: "assistant", content: response.content, toolCalls: calls,
      ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}) });
    for (const [index, call] of calls.entries()) {
      if (signal.aborted) rejectBatch("cancelled", index);
      signal.throwIfAborted();
      const sig = tryStrictToolCallSignature(call);
      requests++;
      if (!sig.ok) {
        options.onToolAttempt?.(call, { disposition: "rejected", failed: true, reason: "invalid-json" });
        history.push({ role: "tool",
          content: JSON.stringify({ ok: false, error: sig.error + "，请修正参数 JSON 格式后继续。" }),
          toolCallId: call.id, toolName: call.name, toolExecuted: false, toolStatus: "error" });
        continue;
      }
      const cached = signatureOutputs.get(sig.signature);
      let reuse: boolean | "inline" = true;
      if (cached && options.reuseToolResult) {
        try {
          reuse = await options.reuseToolResult(call, cached.output, cached.id);
        } catch (error) {
          rejectBatch("reuse-check-failed", index);
          throw error;
        }
      }
      if (cached && reuse) {
        if (signal.aborted) rejectBatch("cancelled", index);
        signal.throwIfAborted();
        duplicateHits += 1;
        options.onToolAttempt?.(call, { disposition: "reused", failed: false, signature: sig.signature });
        // 原结果仍在本轮历史内。长回执只指向原调用，不把同一份正文重复送进后续每一轮。
        const content = reuse === "inline" ? cached.output : JSON.stringify({
          ok: true, reusedFromHistory: true, sourceCallId: cached.id,
          ...(cached.output.length <= 1000 ? { result: cached.output } :
            { note: "相同参数已执行，完整结果见 sourceCallId 对应的工具回执。无需重发。", preview: cached.output.slice(0, 240) })
        });
        if (reuse === "inline") signatureOutputs.set(sig.signature, { id: call.id, output: cached.output });
        history.push({ role: "tool", content, toolCallId: call.id, toolName: call.name, toolExecuted: false, toolStatus: "completed" });
        continue;
      }
      const start = Date.now();
      const result = await abortable(() => execute(call, signal), signal).catch((error: unknown) => {
        options.onToolAttempt?.(call, { disposition: "unknown", failed: true, signature: sig.signature, reason: "executor-threw" });
        rejectBatch("batch-stopped", index + 1);
        throw error;
      });
      const outcome = result.outcome;
      const mismatch = result.callId !== call.id || result.toolName !== call.name;
      const failed = mismatch || outcome?.stopToolCalls === true || !result.ok || (outcome !== undefined && outcome.status !== "succeeded");
      options.onToolAttempt?.(call, { signature: sig.signature, failed,
        disposition: mismatch ? "unknown" : result.executed === false ? "rejected" : "executed",
        ...(failed ? { reason: mismatch ? "receipt-mismatch" : outcome?.category ?? "execution" } : {}) });
      const correctable = outcome?.status === "failed" && outcome.retryAdvice === "correct-input" &&
        outcome.category !== "policy" && outcome.stateChanged !== true;
      // 纯查询抛错也会收到宿主的 unknown。保留失败回执供角色改查，不重放，也不缓存。
      const queryError = !result.ok && result.executed === true && outcome?.category === "execution" &&
        outcome.status === "unknown" && outcome.retryAdvice === "verify-first" && outcome.stateChanged !== true &&
        tools.some(tool => tool.name === call.name && tool.metadata?.readOnly === true);
      if (mismatch || outcome?.stopToolCalls ||
          (failed && !correctable && !queryError)) {
        rejectBatch("batch-stopped", index + 1);
        throw new Error("角色工具执行失败或被策略阻止: " + call.name);
      }
      recovery.observe(result);
      const end = Date.now();
      toolMs += end - start;
      if (outcome?.stateChanged || outcome?.status === "unknown") signatureOutputs.clear();
      else if (failed) signatureOutputs.delete(sig.signature);
      if (!failed && result.executed !== false && !outcome?.stateChanged) signatureOutputs.set(sig.signature, { id: call.id, output: result.output });
      history.push({ role: "tool", content: result.output, toolCallId: call.id, toolName: call.name,
        toolStatus: failed ? "error" : "completed", toolExecuted: result.executed ?? true, toolOutcome: outcome, time: { start, end }, ...(result.contentParts ? { parts: result.contentParts } : {}) });
    }
  }
  throw new Error("角色回合预算耗尽");
}
