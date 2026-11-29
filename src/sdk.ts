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
  ContextBuilderKey,
  ModelProviderKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type AgentRunner,
  type ApprovalPort,
  type ApprovalRequest,
  type ContextBuilder,
  type PolicyDecision,
  type PolicyService,
  type SessionService,
  type ToolExecutor,
  type ToolRegistry
} from "./contracts/services.ts";
