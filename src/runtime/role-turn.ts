import type { ChatMessage, ModelProvider, ModelUsage } from "../contracts/model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../contracts/tool.ts";
import { addModelUsage } from "./model-usage.ts";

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
}

export interface RoleTurnResult {
  readonly reply: string;
  readonly history: ChatMessage[];
  readonly usage?: ModelUsage | undefined;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function callSignature(call: ToolCall): string {
  let args: unknown;
  try { args = JSON.parse(call.rawArguments); } catch { throw new Error("工具参数必须是合法 JSON 对象: " + call.name); }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error("工具参数必须是 JSON 对象: " + call.name);
  }
  return call.name + "::" + canonicalJson(args);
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
  const history: ChatMessage[] = [];
  const ids = new Set<string>(), signatures = new Set<string>();
  let pending = new Set<string>();
  for (const message of options.history ?? []) {
    if (message.role === "system" || !["user", "assistant", "tool"].includes(message.role)) {
      throw new Error("角色续跑历史不能包含系统消息");
    }
    if (message.role === "tool") {
      if (!message.toolCallId || !pending.delete(message.toolCallId)) throw new Error("角色续跑历史工具结果不匹配");
    } else {
      if (pending.size) throw new Error("角色续跑历史缺少工具结果");
      if (message.toolCalls?.length) {
        if (message.role !== "assistant") throw new Error("角色续跑历史工具调用无效");
        pending = new Set();
        for (const call of message.toolCalls) {
          if (!call.id.trim() || !names.has(call.name) || ids.has(call.id)) throw new Error("角色续跑历史工具调用无效");
          const signature = callSignature(call);
          if (signatures.has(signature)) throw new Error("角色续跑历史包含重复工具调用");
          ids.add(call.id); signatures.add(signature); pending.add(call.id);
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
      return { reply: response.content, history, ...(usage ? { usage } : {}) };
    }
    if (callsExecuted + calls.length > maxToolCalls || step + 1 >= maxSteps) throw new Error("角色回合预算耗尽");
    // 整批预检，避免前面的工具已执行后才发现后续调用越权或重复。
    for (const call of calls) {
      if (!call.id.trim() || !names.has(call.name) || ids.has(call.id)) throw new Error("工具不在白名单或调用标识重复: " + call.name);
      const signature = callSignature(call);
      if (signatures.has(signature)) throw new Error("拒绝重复工具调用: " + call.name);
      ids.add(call.id); signatures.add(signature);
    }
    history.push({ role: "assistant", content: response.content, toolCalls: calls,
      ...(response.reasoningContent ? { reasoningContent: response.reasoningContent } : {}) });
    for (const call of calls) {
      signal.throwIfAborted();
      callsExecuted += 1;
      const result = await abortable(() => execute(call, signal), signal);
      if (result.callId !== call.id || result.toolName !== call.name || !result.ok || result.outcome?.status === "failed" || result.outcome?.stopToolCalls) {
        throw new Error("角色工具执行失败或被策略阻止: " + call.name);
      }
      history.push({ role: "tool", content: result.output, toolCallId: call.id, toolName: call.name,
        toolStatus: "completed", ...(result.contentParts ? { parts: result.contentParts } : {}) });
    }
  }
  throw new Error("角色回合预算耗尽");
}
