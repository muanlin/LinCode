/**
 * LinCode - Agent 能力扩展服务契约：模型切换、上下文压缩、任务计划、轨迹与子代理
 */

import { defineServiceKey, type Disposer } from "../plugin.ts";
import type {
  ActiveModelSelection,
  ChatMessage,
  DiscoveredModelInfo,
  ModelCatalogEntry,
  ModelDiscoveryRequest,
  ModelProvider,
  ModelProviderConfig,
  ModelUsage,
  ProviderModelConfig,
  ProviderSummary,
  ThinkingLevel
} from "../model.ts";
import type { ToolOutcome } from "../tool.ts";

export interface ModelSwitcherService {
  getCurrentModel(): ModelProvider;
  listEntries(): readonly ModelCatalogEntry[];
  /** 列出全部提供商（含内置与自定义，密钥仅返回脱敏状态） */
  listProviders(): readonly ProviderSummary[];
  /** 读取单个提供商的完整配置（含 apiKeyEnv 等非敏感设置） */
  getProvider(providerId: string): ModelProviderConfig | undefined;
  /** 新增或更新提供商；apiKey 为字符串时保存，为 null 时清除，省略则不改动凭证 */
  upsertProvider(config: ModelProviderConfig, apiKey?: string | null): ProviderSummary;
  /** 删除自定义提供商，或重置内置提供商覆盖；返回是否发生变更 */
  deleteProvider(providerId: string): boolean;
  /** 将内置提供商恢复为出厂默认（无默认时删除自定义配置） */
  resetProvider(providerId: string): ProviderSummary | undefined;
  /** 实时探测提供商 /models 端点返回的全部可用模型 */
  discoverModels(request: ModelDiscoveryRequest): Promise<readonly DiscoveredModelInfo[]>;
  /** 采纳探测到的模型列表，保留已有模型的自定义调优参数 */
  adoptProviderModels(
    providerId: string,
    models: readonly ProviderModelConfig[]
  ): ProviderSummary;
  /** 当前激活的提供商与模型 */
  getActiveSelection?(): ActiveModelSelection | undefined;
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
  /** 获取轻量辅助模型（用于上下文压缩/摘要等后台任务，未配置时返回 undefined 并回退主模型） */
  getFastModel?(): ModelProvider | undefined;
  /** 获取当前配置的轻量辅助模型标识（如 `deepseek/deepseek-chat`） */
  getFastModelId?(): string | undefined;
  /** 设置或清除（传 null）轻量辅助模型 */
  setFastModel?(target: string | null): { provider?: ModelProvider; entry?: ModelCatalogEntry };
  onChange(listener: (provider: ModelProvider) => void): Disposer;
}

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

export interface TrajectoryPolicyDecisionView {
  mode: string;
  permissionMode: string;
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface TrajectoryToolEntryView {
  durationMs?: number | undefined;
  executed?: boolean | undefined;
  callId: string;
  name: string;
  rawArguments: string;
  policy?: TrajectoryPolicyDecisionView | undefined;
  ok?: boolean | undefined;
  outputPreview?: string | undefined;
  outcome?: ToolOutcome | undefined;
}

export interface TrajectoryStepView {
  modelMs?: number | undefined;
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
  status: "running" | "completed" | "cancelled" | "budget_exhausted" | "partial" | "blocked" | "error";
  steps: readonly TrajectoryStepView[];
  source: "live" | "history";
}

export interface TrajectoryService {
  getTurns(sessionId?: string): readonly TrajectoryTurnView[];
  clearSession(sessionId?: string): void;
}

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
  /** 可选后端 ID：默认 "builtin"；可指定已注册的外部 CLI 后端 */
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
  timeline?: string[];
  needsRevision?: boolean;
  /** 发起任务的主会话，与子代理自己的 sessionId 分开。 */
  ownerSessionId?: string | undefined;
  progressTokens?: number | undefined;
  tokensPartial?: boolean | undefined;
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
      onActivity?: (summary: string) => void;
      onProgress?:
        | ((
            message: string,
            metrics?: { steps?: number | undefined; toolCallsExecuted?: number | undefined; totalTokens?: number | undefined; tokensPartial?: boolean | undefined }
          ) => void)
        | undefined;
    }
  ): Promise<{
    status: Exclude<SubagentStatus, "queued" | "running">;
    needsRevision?: boolean;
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

/** 上下文窗口压力评估结果 */
export interface ContextPressure {
  estimatedTokens: number;
  maxContextTokens: number;
  ratio: number;
  lastReportedPromptTokens?: number | undefined;
  needsCompaction: boolean;
}

/** 单会话非破坏性压缩状态（不改写 SessionService 原始历史） */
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

/** 长上下文自动压缩与预算治理服务契约 */
export interface CompactionService {
  evaluatePressure(history: readonly ChatMessage[], sessionId?: string): ContextPressure;
  recordUsage(sessionId: string, usage: ModelUsage): void;
  getState(sessionId: string): CompactionState | undefined;
  compact(options?: CompactionOptions): Promise<CompactionResult>;
  compactIfNeeded(sessionId?: string, signal?: AbortSignal): Promise<CompactionResult>;
  pruneToolContent(content: string, maxChars: number): string;
  clearState(sessionId: string): Promise<void> | void;
}

export const ModelSwitcherKey = defineServiceKey<ModelSwitcherService>("model.switcher");
/** 统一模型管理器兼容别名（与 ModelSwitcherKey 指向同一服务） */
export const ModelManagerKey = ModelSwitcherKey;
export const TaskPlanServiceKey = defineServiceKey<TaskPlanService>("task.plan");
export const TrajectoryServiceKey = defineServiceKey<TrajectoryService>("agent.trajectory");
export const SubagentServiceKey = defineServiceKey<SubagentService>("agent.subagent");
export const CompactionServiceKey = defineServiceKey<CompactionService>("context.compaction");

export interface LspDiagnosticItem {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly code?: string | undefined;
  readonly source?: string | undefined;
  readonly message: string;
}

export interface LspDiagnosticsResult {
  readonly source: "lsp" | "tsc-fallback" | "unavailable";
  readonly serverId?: string | undefined;
  readonly diagnostics: readonly LspDiagnosticItem[];
  readonly note?: string | undefined;
}

export interface LspDiagnosticsService {
  checkFile(
    relPath: string,
    options?: {
      readonly lspOnly?: boolean | undefined;
      readonly timeoutMs?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    }
  ): Promise<LspDiagnosticsResult>;
}

export const LspDiagnosticsServiceKey =
  defineServiceKey<LspDiagnosticsService>("lsp.diagnostics");

export type ClarifierMode = "off" | "manual" | "smart";

export interface TaskBrief {
  readonly sessionId: string;
  readonly version: number;
  readonly originalRequest: string;
  readonly goal: string;
  readonly deliverable: string;
  readonly scope: readonly string[];
  readonly constraints: readonly string[];
  readonly acceptance: readonly string[];
  readonly outOfScope: readonly string[];
  readonly assumptions: readonly string[];
  readonly answers: readonly { readonly question: string; readonly answer: string }[];
  readonly source: "answers" | "assumptions" | "drift";
  readonly confirmedByUser: boolean;
  readonly lastDiffSummary?: string | undefined;
  readonly updatedAt: string;
}

export interface ClarifierSessionPrefs {
  readonly skipClarify: boolean;
  readonly onceArmed: boolean;
  readonly intentHandled: boolean;
}

export interface ClarifierStateSnapshot {
  readonly mode: ClarifierMode;
  readonly sessionId: string;
  readonly skipClarify: boolean;
  readonly onceArmed: boolean;
  readonly intentHandled: boolean;
  readonly brief?: TaskBrief | undefined;
}

export interface TaskClarifierService {
  getMode(): ClarifierMode;
  setMode(mode: ClarifierMode): ClarifierMode;
  getBrief(sessionId?: string): TaskBrief | undefined;
  clearBrief(sessionId?: string): void;
  getSessionPrefs(sessionId?: string): ClarifierSessionPrefs;
  setSessionPrefs(
    sessionId: string,
    patch: Partial<Pick<ClarifierSessionPrefs, "skipClarify" | "onceArmed">>
  ): ClarifierSessionPrefs;
  getStateSnapshot(sessionId?: string): ClarifierStateSnapshot;
}

export const TaskClarifierServiceKey =
  defineServiceKey<TaskClarifierService>("agent.task-clarifier");

export type TeamStatus = "active" | "paused" | "completed" | "cancelled";

export type TeamTaskStatus =
  | "pending"
  | "claimed"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled"
  | "needs_verification";

export interface TeamTaskView {
  readonly id: string;
  readonly subject: string;
  readonly description?: string | undefined;
  readonly status: TeamTaskStatus;
  readonly assignee?: string | undefined;
  readonly dependencies: readonly string[];
  readonly depth: number;
  readonly writeScope: readonly string[];
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly attempt: number;
  readonly maxRetries: number;
  readonly attemptId?: string | undefined;
  readonly runId?: string | undefined;
  readonly backend?: string | undefined;
  readonly output?: string | undefined;
  readonly evidence?: string | undefined;
  readonly error?: string | undefined;
  readonly updatedAt: string;
}

export interface TeamMemberView {
  readonly name: string;
  readonly role: string;
  readonly backend: string;
  readonly status: "idle" | "working" | "removed";
  readonly activeTaskId?: string | undefined;
  readonly activeRunId?: string | undefined;
}

export interface TeamMessageView {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: "report" | "message" | "scope_request" | "system";
  readonly content: string;
  readonly status: "queued" | "delivered" | "read" | "rejected";
  readonly createdAt: string;
}

export interface TeamSnapshotView {
  readonly id: string;
  readonly name: string;
  readonly goal?: string | undefined;
  readonly sessionId: string;
  readonly status: TeamStatus;
  readonly members: readonly TeamMemberView[];
  readonly tasks: readonly TeamTaskView[];
  readonly messages: readonly TeamMessageView[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentTeamService {
  listTeams(sessionId?: string): readonly TeamSnapshotView[];
  getTeam(teamId: string, sessionId?: string): TeamSnapshotView | undefined;
  pauseTeam(teamId: string, sessionId?: string): Promise<TeamSnapshotView | undefined>;
  resumeTeam(teamId: string, sessionId?: string): Promise<TeamSnapshotView | undefined>;
  cancelTeam(teamId: string, sessionId?: string): Promise<TeamSnapshotView | undefined>;
}

export const AgentTeamServiceKey =
  defineServiceKey<AgentTeamService>("agent.teams");

// ── Agent Skills (SKILL.md) 契约 ─────────────────────────
export interface SkillSummary {
  readonly name: string;
  readonly description: string;
  readonly version?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly source: "workspace" | "user";
  readonly path: string;
}

export interface LoadedSkill extends SkillSummary {
  readonly content: string;
  readonly directory: string;
}

export interface SkillRegistryService {
  listSkills(query?: string): readonly SkillSummary[];
  loadSkill(name: string): Promise<LoadedSkill | undefined>;
  readSkillReference(name: string, referencePath: string): Promise<string>;
  rescan(): Promise<readonly SkillSummary[]>;
}

export const SkillRegistryServiceKey =
  defineServiceKey<SkillRegistryService>("agent.skills");

// ── 跨会话持久化记忆 (agent-memory) 契约 ─────────────────
export type MemoryCategory = "fact" | "preference" | "decision" | "convention" | "note";

export interface MemoryRecord {
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly category: MemoryCategory;
  readonly tags: readonly string[];
  readonly pinned: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MemorySearchHit {
  readonly record: MemoryRecord;
  readonly score: number;
}

export interface MemoryService {
  search(query: string, options?: { category?: MemoryCategory | undefined; tags?: readonly string[] | undefined; limit?: number | undefined }): Promise<readonly MemorySearchHit[]>;
  list(options?: { category?: MemoryCategory | undefined; limit?: number | undefined }): Promise<readonly MemoryRecord[]>;
  save(input: { id?: string | undefined; title: string; content: string; category?: MemoryCategory | undefined; tags?: readonly string[] | undefined; pinned?: boolean | undefined }): Promise<MemoryRecord>;
  remove(id: string): Promise<boolean>;
}

export const MemoryServiceKey =
  defineServiceKey<MemoryService>("agent.memory");
