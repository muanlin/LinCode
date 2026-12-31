/**
 * LinCode - 核心业务服务契约：Agent 循环、模型、工具、策略、审批、会话与上下文
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type { ChatMessage, ContentPart, ModelProvider, ModelToolSpec, ModelUsage } from "../model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../tool.ts";
import type { RuntimeMode } from "./runtime-ext.ts";

export interface AgentInstructionInput {
  readonly sessionId: string;
  readonly mode: RuntimeMode;
  readonly input: string;
  readonly placement?: "static" | "ephemeral" | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AgentInstructionContributor {
  readonly id: string;
  readonly placement?: "static" | "ephemeral" | undefined;
  contribute(input: AgentInstructionInput): readonly string[] | Promise<readonly string[]>;
}

export interface AgentInstructionRegistry {
  register(contributor: AgentInstructionContributor): Disposer;
  collect(input: AgentInstructionInput, maxChars: number): Promise<readonly string[]>;
}

export const AgentInstructionRegistryKey =
  defineServiceKey<AgentInstructionRegistry>("agent.instructions");

export interface AgentTurnMiddlewareInput {
  readonly sessionId: string;
  readonly mode: RuntimeMode;
  readonly userInput: string;
  readonly history: readonly ChatMessage[];
  readonly hasAttachments: boolean;
  readonly signal: AbortSignal;
}

export interface AgentTurnMiddlewareResult {
  readonly cancel?: boolean | undefined;
  readonly reply?: string | undefined;
  readonly reason?: string | undefined;
  readonly userInput?: string | undefined;
}

export interface AgentTurnMiddleware {
  readonly id: string;
  readonly priority?: number | undefined;
  beforeTurn(
    input: AgentTurnMiddlewareInput
  ): Promise<AgentTurnMiddlewareResult | void> | AgentTurnMiddlewareResult | void;
}

export interface AgentTurnMiddlewareRegistry {
  register(middleware: AgentTurnMiddleware): Disposer;
  runBeforeTurn(input: AgentTurnMiddlewareInput): Promise<AgentTurnMiddlewareResult>;
}

export const AgentTurnMiddlewareRegistryKey =
  defineServiceKey<AgentTurnMiddlewareRegistry>("agent.turn.middleware");

/** 业务插件可否决越序操作和过早结束，不能替代宿主权限策略。 */
export interface AgentGuard {
  beforeTool(name: string, args: Readonly<Record<string, unknown>>): Promise<string | undefined>;
  pending(): string | undefined;
  /** 在无法继续推进时生成可复核的部分结果，保留未验收状态。 */
  handoff?(reason: string): Promise<string | undefined>;
}

export interface AgentGuardRegistry {
  register(guard: AgentGuard): Disposer;
  pending(): string | undefined;
  /** 在无法继续推进时生成可复核的部分结果，保留未验收状态。 */
  handoff?(reason: string): Promise<string | undefined>;
}

export const AgentGuardRegistryKey = defineServiceKey<AgentGuardRegistry>("agent.guards");

export interface AgentTurnResult {
  status: "completed" | "budget_exhausted" | "partial" | "blocked" | "cancelled";
  reply: string;
  steps: number;
  toolCallsExecuted: number;
  usage?: ModelUsage | undefined;
}

export interface PolicyDecision {
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface PolicyService {
  evaluate(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PolicyDecision>;
}

export type ApprovalKind = "standard" | "delete" | "escalation";

export interface PermissionRuleProposal {
  readonly label: string;
  readonly tool: string;
  readonly path?: string | undefined;
  readonly command?: string | undefined;
  readonly url?: string | undefined;
}

export type ApprovalScope = "once" | "session" | "project";

export interface ApprovalDecision {
  readonly approved: boolean;
  readonly scope?: ApprovalScope | undefined;
}

export interface ApprovalRequest {
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
  diffLines?: readonly string[] | undefined;
  kind?: ApprovalKind | undefined;
  requireExplicitConfirm?: boolean | undefined;
  suggestedRule?: PermissionRuleProposal | undefined;
}

export interface ApprovalPort {
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
  requestApprovalDecision?(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision>;
}

export interface ApprovalUiEvent {
  request: ApprovalRequest;
  signal?: AbortSignal | undefined;
  respond(approved: boolean): void;
  respondDecision?(decision: ApprovalDecision): void;
  /** Claim the request synchronously when answering after the listener returns. */
  claim?(): boolean;
}

export interface QuestionOptionItem {
  label: string;
  description?: string | undefined;
  /** 为 true 时选择该选项可直接结束问卷（如跳过、取消或采用默认假设），不要求补齐其他题目。 */
  skipValidation?: boolean | undefined;
}

export interface QuestionPromptItem {
  question: string;
  header?: string | undefined;
  options: readonly QuestionOptionItem[];
  multiple?: boolean | undefined;
  allowCustom?: boolean | undefined;
}

export interface QuestionRequest {
  questions: readonly QuestionPromptItem[];
}

export interface QuestionUiEvent {
  request: QuestionRequest;
  signal?: AbortSignal | undefined;
  respond(answers: string[][] | null): void;
  /** Claim the request synchronously when answering after the listener returns. */
  claim?(): boolean;
}

export interface ToolRegistry {
  /** 单次工具文本回执预算，可用于在截断前分页。 */
  readonly maxOutputChars?: number;
  register(tool: ToolDefinition): Disposer;
  list(): ToolDefinition[];
  listSpecs(): ModelToolSpec[];
  get(name: string): ToolDefinition | undefined;
}

export interface ToolExecutor {
  execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult>;
}

export interface SessionSwitchResult {
  sessionId: string;
  messages: ChatMessage[];
  created: boolean;
}

export interface SessionForkOptions {
  /** 从哪条消息索引（0-based，含该节点）分叉；省略时从当前会话末尾分叉 */
  upToIndex?: number | undefined;
  /** 可选指定新会话 ID；省略时自动生成唯一 ID */
  newSessionId?: string | undefined;
  /** 设置为 false 时创建分支并保留当前活跃会话。 */
  activate?: boolean | undefined;
}

export interface SessionForkResult {
  sourceSessionId: string;
  sessionId: string;
  forkedUpToIndex: number;
  messages: ChatMessage[];
}

export interface SessionEvent {
  formatVersion: number;
  sessionId: string;
  seq: number;
  timestamp: string;
  type: "message";
  message: ChatMessage;
}

export interface SessionTurnEndEvent {
  formatVersion: number;
  sessionId: string;
  seq: number;
  timestamp: string;
  type: "turn_end";
  modelId: string;
  status: "completed" | "budget_exhausted" | "partial" | "blocked" | "cancelled" | "error";
  endReason?: string | undefined;
  time: { readonly start: number; readonly end: number };
  usage?: ModelUsage | undefined;
}

export type SessionTimelineEvent = SessionEvent | SessionTurnEndEvent;

export interface SessionService {
  getHistory(): ChatMessage[];
  append(message: ChatMessage): void;
  /** Persist turn diagnostics separately from conversational history when supported. */
  recordTurnEnd?(event: Omit<SessionTurnEndEvent, "formatVersion" | "sessionId" | "seq" | "timestamp" | "type">): void;
  clear(): void;
  getSessionId?(): string;
  getStorageDir?(): string | undefined;
  switchSession?(sessionId: string): Promise<SessionSwitchResult>;
  forkSession?(newSessionId: string, upToIndex?: number, options?: { activate: boolean }): Promise<SessionForkResult>;
  /** 在回合执行和延后的会话操作期间保护活跃会话。 */
  withTurn?<T>(run: () => Promise<T>, sessionId?: string): Promise<T>;
  /** 在回合内登记会话操作，等终态事件派发后执行。 */
  deferSessionChange?(change: () => Promise<unknown>): boolean;
  listSessionIds?(): Promise<string[]> | string[];
  getSessionMessages?(sessionId: string): Promise<ChatMessage[] | undefined> | ChatMessage[] | undefined;
  /** 读取原始已保存事件，保留时间与序号，且不注入恢复消息。 */
  readSessionEvents?(sessionId: string): Promise<SessionEvent[] | undefined>;
  /** Read message and turn-end records without injecting them into conversation history. */
  readSessionTimeline?(sessionId: string): Promise<SessionTimelineEvent[] | undefined>;
  deleteSession?(sessionId: string): Promise<boolean> | boolean;
}

export interface SessionSummary {
  sessionId: string;
  messageCount: number;
  updatedAt: string;
  preview: string;
  active: boolean;
}

export interface SessionSearchMatch {
  sessionId: string;
  active: boolean;
  matchCount: number;
  snippets: string[];
}

export type SessionExportFormat = "md" | "json" | "jsonl" | "transcript";

export function isSessionExportFormat(value: unknown): value is SessionExportFormat {
  return value === "md" || value === "json" || value === "jsonl" || value === "transcript";
}

export interface SessionExportResult {
  sessionId: string;
  format: SessionExportFormat;
  content: string;
  outputPath?: string | undefined;
}

export interface SessionManager {
  getCurrentSessionId(): string;
  getSessionDir?(): string;
  createSession?(sessionId?: string): Promise<SessionSwitchResult>;
  forkSession?(options?: SessionForkOptions): Promise<SessionForkResult>;
  listSessions(): Promise<SessionSummary[]>;
  findSessions(query: string): Promise<SessionSearchMatch[]>;
  switchSession(sessionId: string): Promise<SessionSwitchResult>;
  exportSession(options: {
    sessionId?: string | undefined;
    format?: SessionExportFormat | undefined;
    outputPath?: string | undefined;
  }): Promise<SessionExportResult>;
  deleteSession(sessionId: string): Promise<void>;
  /**
   * 删除当前活跃会话：先新建空白会话，再删除旧会话文件与内存数据，
   * 触发 session:active-deleted 事件。调用前应先中断正在进行的模型输出。
   */
  deleteActiveSession?(): Promise<SessionSwitchResult>;
}

export interface ContextBuilder {
  buildMessages(history: readonly ChatMessage[], options?: { sessionId?: string | undefined }): ChatMessage[];
}

export interface AgentTurnOptions {
  /** 指定本轮所属会话 ID；省略时使用当前活跃会话 */
  sessionId?: string | undefined;
  /** 随本轮用户消息附带的多模态图像或文件附件 */
  attachments?: readonly ContentPart[] | undefined;
  /** 可选的按任务工具投影；工具发现入口仍保持可用 */
  toolNames?: readonly string[] | undefined;
}

export interface AgentRunner {
  runTurn(userInput: string, signal?: AbortSignal, options?: AgentTurnOptions): Promise<AgentTurnResult>;
  /** 向当前会话正在执行的回合插入中途纠偏指令；无活跃回合或内容为空时返回 false。 */
  steer?(message: string, options?: { readonly sessionId?: string | undefined }): boolean;
}

export const ModelProviderKey = defineServiceKey<ModelProvider>("model.provider");
export const ApprovalPortKey = defineServiceKey<ApprovalPort>("approval.port");
export const PolicyServiceKey = defineServiceKey<PolicyService>("policy.service");
export const ToolRegistryKey = defineServiceKey<ToolRegistry>("tool.registry");
export const ToolExecutorKey = defineServiceKey<ToolExecutor>("tool.executor");
export const SessionServiceKey = defineServiceKey<SessionService>("session.service");
export const SessionManagerKey = defineServiceKey<SessionManager>("session.manager");
export const ContextBuilderKey = defineServiceKey<ContextBuilder>("context.builder");
export const AgentRunnerKey = defineServiceKey<AgentRunner>("agent.runner");
