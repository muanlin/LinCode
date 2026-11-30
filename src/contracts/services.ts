/**
 * LinCode - 核心业务服务契约与 ServiceKey
 *
 * 所有插件之间仅通过本文件中的 ServiceKey 与接口协作，不直接相互导入实现。
 */

import { defineServiceKey, type Disposer, type PluginLifecycleState } from "../contracts/plugin.ts";
import type {
  ChatMessage,
  ModelCatalogEntry,
  ModelProvider,
  ModelToolSpec,
  ModelUsage
} from "./model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "./tool.ts";
import type { AgentTurnResult } from "../loop/agent-loop.ts";

export interface PolicyDecision {
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface PolicyService {
  evaluate(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<PolicyDecision>;
}

export type ApprovalKind = "standard" | "delete" | "escalation";

export interface ApprovalRequest {
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
  diffLines?: readonly string[] | undefined;
  kind?: ApprovalKind | undefined;
  requireExplicitConfirm?: boolean | undefined;
}

export interface ApprovalPort {
  requestApproval(request: ApprovalRequest, signal?: AbortSignal): Promise<boolean>;
}

export interface ApprovalUiEvent {
  request: ApprovalRequest;
  signal?: AbortSignal | undefined;
  respond(approved: boolean): void;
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

export interface SessionForkOptions {
  /** 从哪条消息索引（0-based，含该节点）分叉；省略时从当前会话末尾分叉 */
  upToIndex?: number | undefined;
  /** 可选指定新会话 ID；省略时自动生成唯一 ID */
  newSessionId?: string | undefined;
}

export interface SessionForkResult {
  sourceSessionId: string;
  sessionId: string;
  forkedUpToIndex: number;
  messages: ChatMessage[];
}

export interface SessionService {
  getHistory(): ChatMessage[];
  append(message: ChatMessage): void;
  clear(): void;
  getSessionId?(): string;
  getStorageDir?(): string | undefined;
  switchSession?(sessionId: string): Promise<SessionSwitchResult>;
  forkSession?(newSessionId: string, upToIndex?: number): Promise<SessionForkResult>;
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

export type SlashCommandOutcomeAction = "none" | "clear" | "exit";

export interface CommandExecutionResult {
  handled: boolean;
  action: SlashCommandOutcomeAction;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: readonly string[] | undefined;
  description: string;
  usage?: string | undefined;
  category?: string | undefined;
  execute(
    ctx: SlashCommandContextData
  ): Promise<SlashCommandOutcomeAction | void> | SlashCommandOutcomeAction | void;
}

export interface CommandRegistry {
  register(command: SlashCommandDefinition): Disposer;
  list(): SlashCommandDefinition[];
  search(query: string): SlashCommandDefinition[];
  get(name: string): SlashCommandDefinition | undefined;
  execute(rawLine: string, cwd: string, io: SlashCommandIo): Promise<boolean>;
  executeWithResult(
    rawLine: string,
    cwd: string,
    io: SlashCommandIo
  ): Promise<CommandExecutionResult>;
}

/** 命令管理器契约别名（与 CommandRegistry 共享同一服务键） */
export type CommandManager = CommandRegistry;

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

export interface DialogKeyEvent {
  name?: string | undefined;
  ctrl?: boolean | undefined;
  meta?: boolean | undefined;
  shift?: boolean | undefined;
}

export interface DialogRenderState {
  title: string;
  subtitle?: string | undefined;
  searchable?: boolean | undefined;
  canGoBack?: boolean | undefined;
  query: string;
  items: readonly DialogOption[];
  selectedIndex: number;
  scrollOffset: number;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
}

export interface DialogService {
  openModal(spec: ModalSpec): void;
  pushModal?(spec: ModalSpec): void;
  popModal?(): void;
  updateModal(patch: Partial<ModalSpec>): void;
  closeModal(): void;
  isModalOpen(): boolean;
  getRenderState?(): DialogRenderState | undefined;
  onRenderChange?(listener: (state: DialogRenderState | undefined) => void): Disposer;
  setViewportLimits?(limits: { maxBodyRows?: number | undefined; maxScroll?: number | undefined }): void;
  handleKey?(str: string, key: DialogKeyEvent): boolean;
  handleScroll?(delta: number): void;
  handleSelectItem?(index: number, item: DialogOption): void;
  handleAction?(actionKey: string): void;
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
  kind: "create" | "edit" | "write" | "delete";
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
  getCreatedPaths?(): readonly string[];
  recordCreatedPath?(path: string): void;
  removeCreatedPath?(path: string): void;
}

export type SandboxKind = "local" | "container";

export interface SandboxExecRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  env?: Readonly<Record<string, string>> | undefined;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  sandboxKind: SandboxKind;
}

export interface SandboxInfo {
  kind: SandboxKind;
  rootDir: string;
  networkEnabled: boolean;
  description: string;
}

export interface SandboxService {
  getInfo(): SandboxInfo;
  execute(request: SandboxExecRequest, signal?: AbortSignal): Promise<SandboxExecResult>;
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

export interface ModelSwitcherService {
  getCurrentModel(): ModelProvider;
  listEntries(): readonly ModelCatalogEntry[];
  switchModel(target: string): { provider: ModelProvider; entry: ModelCatalogEntry };
  onChange(listener: (provider: ModelProvider) => void): Disposer;
}

export interface TrajectoryPolicyDecisionView {
  mode: string;
  permissionMode: string;
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface TrajectoryToolEntryView {
  callId: string;
  name: string;
  rawArguments: string;
  policy?: TrajectoryPolicyDecisionView | undefined;
  ok?: boolean | undefined;
  outputPreview?: string | undefined;
}

export interface TrajectoryStepView {
  step: number;
  promptInfo?:
    | {
        messageCount: number;
        systemPrompts: readonly string[];
        toolNames: readonly string[];
      }
    | undefined;
  replyPreview?: string | undefined;
  usage?: ModelUsage | undefined;
  tools: readonly TrajectoryToolEntryView[];
}

export interface TrajectoryTurnView {
  turnIndex: number;
  userInput: string;
  startedAt: string;
  status: "running" | "completed" | "cancelled" | "budget_exhausted" | "error";
  steps: readonly TrajectoryStepView[];
  source: "live" | "history";
}

export interface TrajectoryService {
  getTurns(sessionId?: string): readonly TrajectoryTurnView[];
  clearSession(sessionId?: string): void;
}

export type PluginSourceKind = "builtin" | "configured" | "discovered";

export interface ManagedPluginRecord {
  id: string;
  version: string;
  source: PluginSourceKind;
  enabled: boolean;
  state: PluginLifecycleState | "disabled" | "load_error";
  modulePath?: string | undefined;
  provides: readonly string[];
  requires: readonly string[];
  missingRequires: readonly string[];
  tools?: readonly string[] | undefined;
  error?: string | undefined;
  protected?: boolean | undefined;
}

export interface PluginScanResult {
  scannedDirs: readonly string[];
  discoveredIds: readonly string[];
  errors: readonly { path: string; error: string }[];
}

export interface PluginManagerService {
  listPlugins(): readonly ManagedPluginRecord[];
  getPlugin(id: string): ManagedPluginRecord | undefined;
  enablePlugin(id: string): Promise<ManagedPluginRecord>;
  disablePlugin(id: string): Promise<ManagedPluginRecord>;
  togglePlugin(id: string): Promise<ManagedPluginRecord>;
  reloadPlugin(id: string): Promise<ManagedPluginRecord>;
  rescanLocalPlugins(): Promise<PluginScanResult>;
  mountExternalPlugin(options: {
    id: string;
    modulePath: string;
    config?: unknown;
    reloadIfExists?: boolean | undefined;
  }): Promise<ManagedPluginRecord>;
}

export const ModelProviderKey = defineServiceKey<ModelProvider>("model.provider");
export const ModelSwitcherKey = defineServiceKey<ModelSwitcherService>("model.switcher");
export const TrajectoryServiceKey = defineServiceKey<TrajectoryService>("agent.trajectory");
export const PluginManagerKey = defineServiceKey<PluginManagerService>("plugin.manager");
export const ApprovalPortKey = defineServiceKey<ApprovalPort>("approval.port");
export const PolicyServiceKey = defineServiceKey<PolicyService>("policy.service");
export const ToolRegistryKey = defineServiceKey<ToolRegistry>("tool.registry");
export const ToolExecutorKey = defineServiceKey<ToolExecutor>("tool.executor");
export const SessionServiceKey = defineServiceKey<SessionService>("session.service");
export const SessionManagerKey = defineServiceKey<SessionManager>("session.manager");
export const CommandRegistryKey = defineServiceKey<CommandRegistry>("command.registry");
export const CommandManagerKey = CommandRegistryKey;
export const DialogServiceKey = defineServiceKey<DialogService>("ui.dialog");
export const ContextBuilderKey = defineServiceKey<ContextBuilder>("context.builder");
export const AgentRunnerKey = defineServiceKey<AgentRunner>("agent.runner");
export const ModeServiceKey = defineServiceKey<ModeService>("runtime.mode");
export const PermissionServiceKey = defineServiceKey<PermissionService>("permission.service");
export const TaskPlanServiceKey = defineServiceKey<TaskPlanService>("task.plan");
export const SandboxServiceKey = defineServiceKey<SandboxService>("sandbox.service");
