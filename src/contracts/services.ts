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
  diffLines?: readonly string[] | undefined;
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

export interface SessionSwitchResult {
  sessionId: string;
  messages: ChatMessage[];
  created: boolean;
}

export interface SessionService {
  getHistory(): ChatMessage[];
  append(message: ChatMessage): void;
  clear(): void;
  getSessionId?(): string;
  getStorageDir?(): string | undefined;
  switchSession?(sessionId: string): Promise<SessionSwitchResult>;
  listSessionIds?(): Promise<string[]> | string[];
  getSessionMessages?(sessionId: string): Promise<ChatMessage[] | undefined> | ChatMessage[] | undefined;
  deleteSession?(sessionId: string): Promise<boolean> | boolean;
}

export interface SlashCommandIo {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  raw(line: string): void;
}

export interface SlashCommandContextData {
  args: string[];
  rawArgs: string;
  cwd: string;
  io: SlashCommandIo;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: readonly string[] | undefined;
  description: string;
  usage?: string | undefined;
  execute(ctx: SlashCommandContextData): Promise<void> | void;
}

export interface CommandRegistry {
  register(command: SlashCommandDefinition): Disposer;
  list(): SlashCommandDefinition[];
  get(name: string): SlashCommandDefinition | undefined;
  execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean>;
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

export type SessionExportFormat = "md" | "json" | "jsonl";

export interface SessionExportResult {
  sessionId: string;
  format: SessionExportFormat;
  content: string;
  outputPath?: string | undefined;
}

export interface SessionManager {
  getCurrentSessionId(): string;
  listSessions(): Promise<SessionSummary[]>;
  findSessions(query: string): Promise<SessionSearchMatch[]>;
  switchSession(sessionId: string): Promise<SessionSwitchResult>;
  exportSession(options: {
    sessionId?: string | undefined;
    format?: SessionExportFormat | undefined;
    outputPath?: string | undefined;
  }): Promise<SessionExportResult>;
  deleteSession(sessionId: string): Promise<void>;
}

export interface DialogActionButton {
  key: string;
  label: string;
}

export interface DialogOption {
  id: string;
  label: string;
  description?: string | undefined;
  badge?: string | undefined;
  isHeader?: boolean | undefined;
}

export interface ModalSpec {
  title: string;
  subtitle?: string | undefined;
  searchable?: boolean | undefined;
  initialQuery?: string | undefined;
  items?: readonly DialogOption[] | undefined;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
  onSelect?(item: DialogOption): Promise<void> | void;
  onAction?(actionKey: string, item: DialogOption): Promise<void> | void;
  onClose?(): void;
}

export interface DialogService {
  openModal(spec: ModalSpec): void;
  pushModal?(spec: ModalSpec): void;
  popModal?(): void;
  updateModal(patch: Partial<ModalSpec>): void;
  closeModal(): void;
  isModalOpen(): boolean;
}

export interface ContextBuilder {
  buildMessages(history: readonly ChatMessage[]): ChatMessage[];
}

export interface AgentRunner {
  runTurn(userInput: string, signal?: AbortSignal): Promise<AgentTurnResult>;
}

export type RuntimeMode = "plan" | "build";

export type PermissionPolicyMode = "ask" | "auto-safe" | "allow-all" | "deny-all";

export type TaskStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface TaskStepItem {
  id: string;
  title: string;
  status: TaskStepStatus;
  preview?: string | undefined;
}

export interface TaskPlanSnapshot {
  goal?: string | undefined;
  steps: readonly TaskStepItem[];
  updatedAt: string;
}

export interface FileChangeDiffRecord {
  path: string;
  kind: "create" | "edit" | "write";
  addedLines: number;
  removedLines: number;
  diffLines: readonly string[];
  updatedAt: string;
}

export interface TaskPlanService {
  getPlan(): TaskPlanSnapshot;
  setPlan(goal: string | undefined, steps: readonly TaskStepItem[]): TaskPlanSnapshot;
  clearPlan(): void;
  onPlanChange(listener: (plan: TaskPlanSnapshot) => void): Disposer;
  getFileChanges(): readonly FileChangeDiffRecord[];
  recordFileChange(record: Omit<FileChangeDiffRecord, "updatedAt">): FileChangeDiffRecord;
  clearFileChanges(): void;
  onFileChanges(listener: (changes: readonly FileChangeDiffRecord[]) => void): Disposer;
}

export interface ModeService {
  getMode(): RuntimeMode;
  setMode(mode: RuntimeMode): void;
  toggleMode(): RuntimeMode;
  onChange(listener: (mode: RuntimeMode) => void): Disposer;
  getModeDescription(mode?: RuntimeMode): string;
}

export interface PermissionService {
  getPermissionMode(): PermissionPolicyMode;
  setPermissionMode(mode: PermissionPolicyMode): void;
  cyclePermissionMode(): PermissionPolicyMode;
  onChange(listener: (mode: PermissionPolicyMode) => void): Disposer;
  getPermissionDescription(mode?: PermissionPolicyMode): string;
}

export const ModelProviderKey = defineServiceKey<ModelProvider>("model.provider");
export const ApprovalPortKey = defineServiceKey<ApprovalPort>("approval.port");
export const PolicyServiceKey = defineServiceKey<PolicyService>("policy.service");
export const ToolRegistryKey = defineServiceKey<ToolRegistry>("tool.registry");
export const ToolExecutorKey = defineServiceKey<ToolExecutor>("tool.executor");
export const SessionServiceKey = defineServiceKey<SessionService>("session.service");
export const SessionManagerKey = defineServiceKey<SessionManager>("session.manager");
export const CommandRegistryKey = defineServiceKey<CommandRegistry>("command.registry");
export const DialogServiceKey = defineServiceKey<DialogService>("ui.dialog");
export const ContextBuilderKey = defineServiceKey<ContextBuilder>("context.builder");
export const AgentRunnerKey = defineServiceKey<AgentRunner>("agent.runner");
export const ModeServiceKey = defineServiceKey<ModeService>("runtime.mode");
export const PermissionServiceKey = defineServiceKey<PermissionService>("permission.service");
export const TaskPlanServiceKey = defineServiceKey<TaskPlanService>("task.plan");
