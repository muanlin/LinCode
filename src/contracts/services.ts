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
  ModelUsage,
  ThinkingLevel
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

export interface QuestionOptionItem {
  label: string;
  description?: string | undefined;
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

export type SlashCommandOutcomeAction = "none" | "clear" | "exit" | "prompt";

export interface CommandExecutionResult {
  handled: boolean;
  action: SlashCommandOutcomeAction;
  prompt?: string | undefined;
}

export interface SlashCommandPromptOutcome {
  action: "prompt";
  prompt: string;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: readonly string[] | undefined;
  description: string;
  usage?: string | undefined;
  category?: string | undefined;
  execute(
    ctx: SlashCommandContextData
  ):
    | Promise<SlashCommandOutcomeAction | SlashCommandPromptOutcome | void>
    | SlashCommandOutcomeAction
    | SlashCommandPromptOutcome
    | void;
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
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  initialQuery?: string | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
  items?: readonly DialogOption[] | undefined;
  lines?: readonly string[] | undefined;
  actions?: readonly DialogActionButton[] | undefined;
  footerHint?: string | undefined;
  statusMessage?: string | undefined;
  onSelect?(item: DialogOption): Promise<void> | void;
  onSubmitInput?(value: string): Promise<void> | void;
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
  size?: "compact" | "medium" | "large" | undefined;
  searchable?: boolean | undefined;
  isInputMode?: boolean | undefined;
  inputPlaceholder?: string | undefined;
  maskInput?: boolean | undefined;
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
  buildMessages(history: readonly ChatMessage[], options?: { sessionId?: string | undefined }): ChatMessage[];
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

export type SandboxKind = "local" | "container" | "remote";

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
  switchModel(
    target: string,
    thinkingLevel?: ThinkingLevel | null
  ): { provider: ModelProvider; entry: ModelCatalogEntry };
  getSupportedThinkingLevels?(presetId?: string): readonly ThinkingLevel[];
  setThinkingLevel?(level?: ThinkingLevel): { provider: ModelProvider; entry: ModelCatalogEntry };
  setApiKey?(
    envName: string,
    apiKey: string
  ): { updatedEnvName: string; reloadedActive: boolean };
  getMaskedApiKey?(envName: string): string | undefined;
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

export type PluginPermissionTier =
  | "readonly"
  | "workspace-write"
  | "exec"
  | "network"
  | "full";

export const PLUGIN_PERMISSION_TIER_RANK: Readonly<Record<PluginPermissionTier, number>> = {
  readonly: 0,
  "workspace-write": 1,
  exec: 2,
  network: 3,
  full: 4
};

export type PluginSourceKind = "builtin" | "configured" | "discovered" | "package";

export interface PluginPackageManifestMeta {
  apiVersion: string;
  pluginId?: string | undefined;
  entry?: string | undefined;
  permissionTier: PluginPermissionTier;
  displayName?: string | undefined;
  description?: string | undefined;
  tags?: readonly string[] | undefined;
}

export interface PluginMarketCatalogEntry {
  id: string;
  packageName: string;
  version: string;
  apiVersion: string;
  permissionTier: PluginPermissionTier;
  description: string;
  tags?: readonly string[] | undefined;
  installed: boolean;
  installedVersion?: string | undefined;
  compatible: boolean;
  compatibilityIssue?: string | undefined;
}

export interface ManagedPluginRecord {
  id: string;
  version: string;
  source: PluginSourceKind;
  enabled: boolean;
  state: PluginLifecycleState | "disabled" | "load_error";
  modulePath?: string | undefined;
  packageName?: string | undefined;
  permissionTier?: PluginPermissionTier | undefined;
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
  listMarketCatalog?(): Promise<readonly PluginMarketCatalogEntry[]>;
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

export type SubagentStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "budget_exhausted";

export type SubagentContextMode = "isolated" | "fork";

export interface SubagentBudgetSpec {
  maxSteps?: number | undefined;
  maxToolCalls?: number | undefined;
  timeoutMs?: number | undefined;
}

export interface SubagentSpawnRequest {
  /** 子代理要执行的明确任务指令 */
  task: string;
  /** 可选角色标识，用于日志、TUI 与结果追踪，例如 "code-reviewer" */
  role?: string | undefined;
  /** 上下文模式：isolated（全新上下文）或 fork（从父会话快照分叉），默认 isolated */
  mode?: SubagentContextMode | undefined;
  /** mode === "fork" 时指定分叉节点索引（0-based，含该节点）；省略时取父会话末尾 */
  forkUpToIndex?: number | undefined;
  /** 可选后端 ID：默认 "builtin"；P15-2 可指定 "claude-code" / "codex" 等外部后端 */
  backend?: string | undefined;
  /** 可选系统提示词 */
  systemPrompt?: string | undefined;
  /** 可选允许的工具白名单（省略则继承父级安全工具集，且默认排除子代理递归工具） */
  allowedTools?: readonly string[] | undefined;
  /** 可选禁止的工具黑名单 */
  deniedTools?: readonly string[] | undefined;
  /** 是否允许该子代理继续派生下一级子代理（仍受 maxDepth 限制），默认 false */
  allowNestedSpawn?: boolean | undefined;
  /** 局部预算上限（与共享预算取较小值） */
  budget?: SubagentBudgetSpec | undefined;
  /** 可选父运行 ID（用于深度计算与树状取消传播） */
  parentRunId?: string | undefined;
  /** 可选指定子会话 ID（仅在持久化分叉时使用，需符合 SESSION_ID_PATTERN） */
  sessionId?: string | undefined;
  /** 可选工作目录（相对于 rootDir，默认工作区根目录） */
  cwd?: string | undefined;
}

export interface SubagentRunRecord {
  runId: string;
  parentRunId?: string | undefined;
  backend: string;
  role: string;
  mode: SubagentContextMode;
  depth: number;
  sessionId: string;
  task: string;
  status: SubagentStatus;
  startedAt: string;
  finishedAt?: string | undefined;
  steps: number;
  toolCallsExecuted: number;
  lastProgress?: string | undefined;
  usage?: ModelUsage | undefined;
  reply?: string | undefined;
  error?: string | undefined;
}

export interface SubagentBudgetSnapshot {
  usedSteps: number;
  maxTotalSteps: number;
  usedToolCalls: number;
  maxTotalToolCalls: number;
  maxDepth: number;
  activeRuns: number;
  queuedRuns: number;
  totalRuns: number;
}

export interface SubagentBackendInfo {
  id: string;
  displayName: string;
  kind: "builtin" | "external";
  readOnly: boolean;
  description: string;
}

export interface SubagentBackend {
  readonly info: SubagentBackendInfo;
  execute(
    request: SubagentSpawnRequest,
    context: {
      runId: string;
      sessionId: string;
      depth: number;
      signal: AbortSignal;
      onProgress?:
        | ((
            message: string,
            metrics?: { steps?: number | undefined; toolCallsExecuted?: number | undefined }
          ) => void)
        | undefined;
    }
  ): Promise<{
    status: Exclude<SubagentStatus, "queued" | "running">;
    reply: string;
    steps: number;
    toolCallsExecuted: number;
    usage?: ModelUsage | undefined;
    error?: string | undefined;
  }>;
}

export interface SubagentService {
  spawn(request: SubagentSpawnRequest, signal?: AbortSignal): Promise<SubagentRunRecord>;
  spawnParallel(
    requests: readonly SubagentSpawnRequest[],
    signal?: AbortSignal
  ): Promise<SubagentRunRecord[]>;
  listRuns(): readonly SubagentRunRecord[];
  getRun(runId: string): SubagentRunRecord | undefined;
  cancelRun(runId: string): boolean;
  cancelAll(): number;
  getBudgetSnapshot?(): SubagentBudgetSnapshot;
  registerBackend(backend: SubagentBackend): Disposer;
  listBackends(): readonly SubagentBackendInfo[];
}

export interface RagSearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
  matchedTerms: readonly string[];
}

export type RagSearchMode = "hybrid" | "bm25" | "vector";

export interface RagSearchOptions {
  topK?: number | undefined;
  pathPrefix?: string | undefined;
  maxSnippetChars?: number | undefined;
  mode?: RagSearchMode | undefined;
}

export interface RagIndexStats {
  rootDir: string;
  fileCount: number;
  chunkCount: number;
  indexedAt: string;
}

export interface RagService {
  search(query: string, options?: RagSearchOptions): Promise<RagSearchHit[]>;
  reindex(): Promise<RagIndexStats>;
  getStats(): RagIndexStats;
}

export const RagServiceKey = defineServiceKey<RagService>("rag.service");

export const SubagentServiceKey = defineServiceKey<SubagentService>("agent.subagent");

/** P16: 本地 Web UI HTTP/SSE 控制面运行信息（不含任何敏感令牌） */
export interface WebServerInfo {
  host: string;
  port: number;
  url: string;
  running: boolean;
  connectedClients: number;
}

/** P16: Web 控制面服务契约；getAuthToken 仅供进程内测试/集成方读取，严禁写入日志 */
export interface WebServerService {
  getInfo(): WebServerInfo;
  getAuthToken(): string;
}

export const WebServerServiceKey = defineServiceKey<WebServerService>("ui.web.server");

/** P17: 上下文窗口压力评估结果 */
export interface ContextPressure {
  estimatedTokens: number;
  maxContextTokens: number;
  ratio: number;
  lastReportedPromptTokens?: number | undefined;
  needsCompaction: boolean;
}

/** P17: 单会话非破坏性压缩状态（不改写 SessionService 原始历史） */
export interface CompactionState {
  sessionId: string;
  /** 已压缩到的非 system 消息索引上限（exclusive） */
  compactedUpToIndex: number;
  summary: string;
  updatedAt: string;
  compactedMessageCount: number;
}

export interface CompactionOptions {
  sessionId?: string | undefined;
  force?: boolean | undefined;
  instructions?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CompactionResult {
  compacted: boolean;
  reason: "threshold" | "manual" | "below_threshold" | "nothing_to_compact";
  beforeTokens: number;
  afterTokens: number;
  compactedMessages: number;
  usedFallbackSummary: boolean;
}

/** P17: 长上下文自动压缩与预算治理服务契约 */
export interface CompactionService {
  evaluatePressure(history: readonly ChatMessage[], sessionId?: string): ContextPressure;
  recordUsage(sessionId: string, usage: ModelUsage): void;
  getState(sessionId: string): CompactionState | undefined;
  compact(options?: CompactionOptions): Promise<CompactionResult>;
  compactIfNeeded(sessionId?: string, signal?: AbortSignal): Promise<CompactionResult>;
  pruneToolContent(content: string, maxChars: number): string;
  clearState(sessionId: string): Promise<void> | void;
}

export const CompactionServiceKey = defineServiceKey<CompactionService>("context.compaction");

/** P20-2: 声明式生命周期钩子阶段 */
export type HookPhase = "PreToolUse" | "PostToolUse" | "TurnEnd";

export interface HookOutcome {
  allow: boolean;
  reason?: string | undefined;
  notes?: readonly string[] | undefined;
}

export interface HookRuleInfo {
  id: string;
  phase: HookPhase;
  matcher?: string | undefined;
  command: string;
  blocking: boolean;
  failClosed: boolean;
  timeoutMs: number;
}

/** P20-2: 声明式生命周期钩子服务契约 */
export interface HookService {
  runPreToolUse(
    input: { callId: string; toolName: string; args: Record<string, unknown> },
    signal?: AbortSignal
  ): Promise<HookOutcome>;
  runPostToolUse(
    input: {
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
      ok: boolean;
      output: string;
    },
    signal?: AbortSignal
  ): Promise<HookOutcome>;
  listHooks(): readonly HookRuleInfo[];
}

export const HookServiceKey = defineServiceKey<HookService>("runtime.hooks");
