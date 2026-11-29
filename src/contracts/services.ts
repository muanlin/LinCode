/**
 * LinCode - 核心业务服务契约与 ServiceKey
 *
 * 所有插件之间仅通过本文件中的 ServiceKey 与接口协作，不直接相互导入实现。
 */

import { defineServiceKey, type Disposer } from "../contracts/plugin.ts";
import type { ChatMessage, ModelProvider, ModelToolSpec } from "./model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "./tool.ts";
import type { AgentTurnResult } from "../loop/agent-loop.ts";

export interface PolicyDecision {
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface PolicyService {
  evaluate(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PolicyDecision>;
}

export interface ApprovalRequest {
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
}

export interface ApprovalPort {
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
}

export interface ToolRegistry {
  register(tool: ToolDefinition): Disposer;
  list(): ToolDefinition[];
  listSpecs(): ModelToolSpec[];
  get(name: string): ToolDefinition | undefined;
}

export interface ToolExecutor {
  execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

export interface SessionService {
  getHistory(): ChatMessage[];
  append(message: ChatMessage): void;
  clear(): void;
}

export interface ContextBuilder {
  buildMessages(history: readonly ChatMessage[]): ChatMessage[];
}

export interface AgentRunner {
  runTurn(userInput: string, signal?: AbortSignal): Promise<AgentTurnResult>;
}

export const ModelProviderKey = defineServiceKey<ModelProvider>("model.provider");
export const ApprovalPortKey = defineServiceKey<ApprovalPort>("approval.port");
export const PolicyServiceKey = defineServiceKey<PolicyService>("policy.service");
export const ToolRegistryKey = defineServiceKey<ToolRegistry>("tool.registry");
export const ToolExecutorKey = defineServiceKey<ToolExecutor>("tool.executor");
export const SessionServiceKey = defineServiceKey<SessionService>("session.service");
export const ContextBuilderKey = defineServiceKey<ContextBuilder>("context.builder");
export const AgentRunnerKey = defineServiceKey<AgentRunner>("agent.runner");
