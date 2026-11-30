/**
 * LinCode - 最小插件开发 SDK (v1.0)
 *
 * 外部插件只需导入本入口中的公共契约与 ServiceKey，无需引用 Agent 内部实现。
 */

export {
  PLUGIN_API_VERSION,
  defineServiceKey,
  type Disposer,
  type PluginContext,
  type PluginDefinition,
  type PluginLifecycleState,
  type PluginLogger,
  type ServiceKey
} from "./contracts/plugin.ts";

export type {
  JsonSchemaObject,
  ToolCall,
  ToolDefinition,
  ToolResult
} from "./contracts/tool.ts";

export {
  AgentRunnerKey,
  ApprovalPortKey,
  CommandManagerKey,
  CommandRegistryKey,
  ContextBuilderKey,
  DialogServiceKey,
  ModeServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  SandboxServiceKey,
  SessionManagerKey,
  SessionServiceKey,
  TaskPlanServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  TrajectoryServiceKey,
  type AgentRunner,
  type ApprovalKind,
  type ApprovalPort,
  type ApprovalRequest,
  type ApprovalUiEvent,
  type CommandExecutionResult,
  type CommandManager,
  type CommandRegistry,
  type ContextBuilder,
  type DialogActionButton,
  type DialogKeyEvent,
  type DialogOption,
  type DialogRenderState,
  type DialogService,
  type FileChangeDiffRecord,
  type ModalSpec,
  type ModeService,
  type ModelSwitcherService,
  type PermissionPolicyMode,
  type PermissionService,
  type ManagedPluginRecord,
  type PluginManagerService,
  type PluginScanResult,
  type PluginSourceKind,
  type PolicyDecision,
  type PolicyService,
  type RuntimeMode,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxInfo,
  type SandboxKind,
  type SandboxService,
  type SessionExportFormat,
  type SessionExportResult,
  type SessionForkOptions,
  type SessionForkResult,
  type SessionManager,
  type SessionSearchMatch,
  type SessionService,
  type SessionSummary,
  type SessionSwitchResult,
  type SlashCommandContextData,
  type SlashCommandDefinition,
  type SlashCommandIo,
  type SlashCommandOutcomeAction,
  type TaskPlanService,
  type TaskPlanSnapshot,
  type TaskStepItem,
  type TaskStepStatus,
  type ToolExecutor,
  type ToolRegistry,
  type TrajectoryPolicyDecisionView,
  type TrajectoryService,
  type TrajectoryStepView,
  type TrajectoryToolEntryView,
  type TrajectoryTurnView
} from "./contracts/services.ts";

export {
  adaptDshPlugin,
  defineTool,
  type DshContext,
  type DshInjectSpec,
  type DshPluginSpec
} from "./runtime/dsh-compat.ts";
