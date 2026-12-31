/**
 * LinCode - 轻量函数式 (apply/inject) 插件兼容层
 *
 * 以单一别名表将短名 / ServiceKey ID 映射到标准 ServiceKey，
 * 支持 default / plugin / createPlugin / { name, inject, apply } 等模块导出格式。
 */

import {
  PLUGIN_API_VERSION,
  defineServiceKey,
  isTaggedPluginDefinition,
  type Disposer,
  type PluginContext,
  type PluginDefinition,
  type ServiceKey
} from "../contracts/plugin.ts";
import { parseSemver } from "../core/semver.ts";
import {
  AgentGuardRegistryKey, AgentInstructionRegistryKey, AgentRunnerKey, AgentTeamServiceKey, AgentTurnMiddlewareRegistryKey, ApprovalPortKey,
  CommandRegistryKey, CompactionServiceKey, ContextBuilderKey, DialogServiceKey,
  HookServiceKey, LspDiagnosticsServiceKey, MemoryServiceKey, ModeServiceKey, ModelProviderKey,
  ModelSwitcherKey, PermissionServiceKey, PluginManagerKey, PolicyServiceKey,
  SandboxServiceKey, SessionManagerKey, SessionServiceKey, SkillRegistryServiceKey, SubagentServiceKey,
  TaskClarifierServiceKey, TaskPlanServiceKey, ToolExecutorKey, ToolRegistryKey, TrajectoryServiceKey,
  TuiLogoKey, UpdaterServiceKey, WebServerServiceKey,
  type AgentRunner, type ApprovalPort, type CommandRegistry, type ContextBuilder,
  type DialogService, type PolicyService, type SessionManager, type SessionService,
  type ToolExecutor, type ToolRegistry
} from "../contracts/services.ts";
import type { ModelProvider } from "../contracts/model.ts";
import type { ToolDefinition } from "../contracts/tool.ts";

export type DshInjectSpec =
  | readonly (string | ServiceKey<unknown>)[]
  | { readonly required?: readonly (string | ServiceKey<unknown>)[]; readonly optional?: readonly (string | ServiceKey<unknown>)[]; };

export interface DshContext extends PluginContext {
  readonly name: string;
  readonly model: ModelProvider;
  readonly tools: ToolRegistry;
  readonly toolRegistry: ToolRegistry;
  readonly toolExecutor: ToolExecutor;
  readonly session: SessionService;
  readonly sessions: SessionManager;
  readonly sessionManager: SessionManager;
  readonly commands: CommandRegistry;
  readonly dialog: DialogService;
  readonly agent: AgentRunner;
  readonly policy: PolicyService;
  readonly approval: ApprovalPort;
  readonly context: ContextBuilder;
  set<T>(keyOrName: string | ServiceKey<T>, implementation: T): Disposer;
  injectEffect(keys: readonly (string | ServiceKey<unknown>)[], callback: (ctx: DshContext) => Disposer | void | Promise<Disposer | void>): Disposer;
  usePlugin<TConfig = unknown>(specOrPlugin: PluginDefinition<TConfig> | DshPluginSpec<TConfig>, config?: unknown): Disposer;
}

export interface DshPluginSpec<TConfig = unknown> {
  readonly name?: string; readonly id?: string; readonly version?: string;
  readonly displayName?: string; readonly description?: string;
  readonly category?: string; readonly categoryLabel?: string;
  readonly icon?: readonly string[]; readonly color?: string;
  readonly inject?: DshInjectSpec; readonly provide?: readonly (string | ServiceKey<unknown>)[];
  readonly validateConfig?: (raw: unknown) => TConfig;
  readonly schema?: (raw: unknown) => TConfig;
  apply(ctx: DshContext, config: TConfig): Promise<Disposer | void> | Disposer | void;
  start?: () => Promise<void> | void;
  stop?: () => Promise<void> | void;
}

const SERVICE_TABLE: readonly [string, ServiceKey<unknown>][] = [
  ["agent.guards", AgentGuardRegistryKey], ["guards", AgentGuardRegistryKey],
  ["agent.instructions", AgentInstructionRegistryKey], ["instructions", AgentInstructionRegistryKey],
  ["agent.turn.middleware", AgentTurnMiddlewareRegistryKey], ["turnMiddleware", AgentTurnMiddlewareRegistryKey],
  ["agent.task-clarifier", TaskClarifierServiceKey], ["taskClarifier", TaskClarifierServiceKey],
  ["agent.teams", AgentTeamServiceKey], ["teams", AgentTeamServiceKey],
  ["agent.runner", AgentRunnerKey], ["agent", AgentRunnerKey],
  ["approval.port", ApprovalPortKey], ["approval", ApprovalPortKey],
  ["command.registry", CommandRegistryKey], ["commands", CommandRegistryKey],
  ["context.compaction", CompactionServiceKey], ["compaction", CompactionServiceKey],
  ["context.builder", ContextBuilderKey], ["context", ContextBuilderKey],
  ["ui.dialog", DialogServiceKey], ["dialog", DialogServiceKey],
  ["ui.tui.logo", TuiLogoKey], ["tuiLogo", TuiLogoKey],
  ["runtime.hooks", HookServiceKey], ["hooks", HookServiceKey],
  ["lsp.diagnostics", LspDiagnosticsServiceKey], ["lsp", LspDiagnosticsServiceKey],
  ["agent.memory", MemoryServiceKey], ["memory", MemoryServiceKey],
  ["agent.skills", SkillRegistryServiceKey], ["skills", SkillRegistryServiceKey],
  ["runtime.mode", ModeServiceKey], ["mode", ModeServiceKey],
  ["model.provider", ModelProviderKey], ["model", ModelProviderKey],
  ["model.switcher", ModelSwitcherKey], ["models", ModelSwitcherKey],
  ["permission.service", PermissionServiceKey], ["permission", PermissionServiceKey],
  ["plugin.manager", PluginManagerKey], ["plugins", PluginManagerKey],
  ["policy.service", PolicyServiceKey], ["policy", PolicyServiceKey],
  ["sandbox.service", SandboxServiceKey], ["sandbox", SandboxServiceKey],
  ["session.manager", SessionManagerKey], ["sessions", SessionManagerKey], ["sessionManager", SessionManagerKey],
  ["session.service", SessionServiceKey], ["session", SessionServiceKey],
  ["agent.subagent", SubagentServiceKey], ["subagent", SubagentServiceKey],
  ["task.plan", TaskPlanServiceKey], ["taskPlan", TaskPlanServiceKey],
  ["tool.executor", ToolExecutorKey], ["toolExecutor", ToolExecutorKey],
  ["tool.registry", ToolRegistryKey], ["tools", ToolRegistryKey], ["toolRegistry", ToolRegistryKey],
  ["agent.trajectory", TrajectoryServiceKey], ["trajectory", TrajectoryServiceKey],
  ["runtime.updater", UpdaterServiceKey], ["updater", UpdaterServiceKey],
  ["web.server", WebServerServiceKey], ["web", WebServerServiceKey]
];
const SERVICE_MAP = new Map<string, ServiceKey<unknown>>(SERVICE_TABLE);

export function resolveDshServiceKey<T = unknown>(keyOrName: string | ServiceKey<T>): ServiceKey<T> {
  if (typeof keyOrName !== "string") return keyOrName;
  const hit = SERVICE_MAP.get(keyOrName);
  if (hit) return hit as ServiceKey<T>;
  return defineServiceKey<T>(keyOrName);
}

export function defineTool(tool: ToolDefinition): ToolDefinition {
  return tool;
}

function resolveKeyList(list?: readonly (string | ServiceKey<unknown>)[]): ServiceKey<unknown>[] {
  return list ? list.map((k) => resolveDshServiceKey(k)) : [];
}

function wrapDshContext(ctx: PluginContext, pluginId: string): DshContext {
  const lazy = <T>(k: ServiceKey<T>) => () => ctx.get(k);
  const dsh = Object.create(ctx) as Record<string, unknown>;
  dsh["name"] = pluginId;
  const props: readonly [string, ServiceKey<unknown>][] = [
    ["model", ModelProviderKey], ["tools", ToolRegistryKey], ["toolRegistry", ToolRegistryKey],
    ["toolExecutor", ToolExecutorKey], ["session", SessionServiceKey], ["sessions", SessionManagerKey],
    ["sessionManager", SessionManagerKey], ["commands", CommandRegistryKey], ["dialog", DialogServiceKey],
    ["agent", AgentRunnerKey], ["policy", PolicyServiceKey], ["approval", ApprovalPortKey], ["context", ContextBuilderKey]
  ];
  for (const [prop, key] of props) Object.defineProperty(dsh, prop, { get: lazy(key), enumerable: true });
  dsh["set"] = <T>(k: string | ServiceKey<T>, impl: T): Disposer => ctx.provide(resolveDshServiceKey(k), impl);
  dsh["injectEffect"] = (keys: readonly (string | ServiceKey<unknown>)[], cb: (c: DshContext) => Disposer | void | Promise<Disposer | void>): Disposer =>
    ctx.inject(resolveKeyList(keys), (subCtx) => cb(wrapDshContext(subCtx, pluginId)));
  dsh["usePlugin"] = <TConfig = unknown>(spec: PluginDefinition<TConfig> | DshPluginSpec<TConfig>, config?: unknown): Disposer => {
    const def = isTaggedPluginDefinition(spec) || typeof (spec as { activate?: unknown }).activate === "function"
      ? (spec as unknown as PluginDefinition<unknown>)
      : (adaptDshPlugin(spec as DshPluginSpec<TConfig>) as unknown as PluginDefinition<unknown>);
    return ctx.plugin(def, config);
  };
  return dsh as unknown as DshContext;
}

export function adaptDshPlugin<TConfig = unknown>(spec: DshPluginSpec<TConfig>): PluginDefinition<TConfig> {
  const id = (spec.id ?? spec.name ?? "external-plugin").trim();
  const version = spec.version ?? "1.0.0";
  if (
    spec.version !== undefined &&
    (typeof spec.version !== "string" ||
      spec.version.trim() === "" ||
      /^[vV]/.test(spec.version.trim()) ||
      parseSemver(spec.version) === undefined)
  ) {
    throw new Error(
      `插件 '${id}' 的 version '${String(spec.version)}' 不是合法的 SemVer 版本号（例如 '1.0.0'）`
    );
  }
  const reqRaw = Array.isArray(spec.inject) ? spec.inject : spec.inject && typeof spec.inject === "object" ? (spec.inject as { required?: readonly (string | ServiceKey<unknown>)[] }).required : undefined;
  const optRaw = !Array.isArray(spec.inject) && spec.inject && typeof spec.inject === "object" ? (spec.inject as { optional?: readonly (string | ServiceKey<unknown>)[] }).optional : undefined;
  const validateConfig = spec.validateConfig ?? spec.schema;
  return {
    id,
    version,
    apiVersion: PLUGIN_API_VERSION,
    ...(spec.displayName !== undefined ? { displayName: spec.displayName } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.category !== undefined ? { category: spec.category } : {}),
    ...(spec.categoryLabel !== undefined ? { categoryLabel: spec.categoryLabel } : {}),
    ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
    ...(spec.color !== undefined ? { color: spec.color } : {}),
    requires: resolveKeyList(reqRaw),
    optionalRequires: resolveKeyList(optRaw),
    provides: resolveKeyList(spec.provide),
    ...(validateConfig !== undefined ? { validateConfig } : {}),
    async activate(ctx, config) {
      const dispose = await spec.apply(wrapDshContext(ctx, id), config);
      if (typeof dispose === "function") ctx.onDispose(dispose);
    },
    ...(spec.start !== undefined ? { start: spec.start } : {}),
    ...(spec.stop !== undefined ? { stop: spec.stop } : {})
  };
}

function isPluginDef(v: unknown): v is PluginDefinition<unknown> {
  return typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "string" && typeof (v as { activate?: unknown }).activate === "function";
}

function isDshSpec(v: unknown): v is DshPluginSpec {
  return typeof v === "object" && v !== null && typeof (v as { apply?: unknown }).apply === "function";
}

export function adaptPluginModule(mod: Record<string, unknown>, fallbackId = "external-plugin"): PluginDefinition<unknown> {
  for (const key of ["plugin", "default"]) {
    const val = mod[key];
    if (isPluginDef(val)) return val;
    if (isDshSpec(val)) return adaptDshPlugin(val);
    if (typeof val === "function") {
      const built = (val as () => unknown)();
      if (isPluginDef(built)) return built;
      if (isDshSpec(built)) return adaptDshPlugin(built);
    }
  }
  if (typeof mod["createPlugin"] === "function") {
    const built = (mod["createPlugin"] as () => unknown)();
    if (isPluginDef(built)) return built;
    if (isDshSpec(built)) return adaptDshPlugin(built);
  }
  if (typeof mod["apply"] === "function") {
    return adaptDshPlugin({
      name: typeof mod["name"] === "string" ? mod["name"] : fallbackId,
      ...(typeof mod["version"] === "string" ? { version: mod["version"] } : {}),
      ...(mod["inject"] !== undefined ? { inject: mod["inject"] as DshInjectSpec } : {}),
      ...(mod["provide"] !== undefined ? { provide: mod["provide"] as readonly (string | ServiceKey<unknown>)[] } : {}),
      apply: mod["apply"] as DshPluginSpec["apply"]
    }) as PluginDefinition<unknown>;
  }
  throw new Error("外部插件模块未导出有效的 PluginDefinition（支持 default / plugin / createPlugin / apply）");
}
