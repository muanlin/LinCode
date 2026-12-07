/**
 * LinCode - 运行时扩展服务契约：模式、权限、沙箱、生命周期钩子与插件管理
 */

import { defineServiceKey, type Disposer, type PluginLifecycleState } from "../plugin.ts";

export type RuntimeMode = "plan" | "build";

export type PermissionPolicyMode = "ask" | "auto-safe" | "allow-all" | "deny-all";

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

/** 声明式生命周期钩子阶段 */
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

/** 声明式生命周期钩子服务契约 */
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

export const ModeServiceKey = defineServiceKey<ModeService>("runtime.mode");
export const PermissionServiceKey = defineServiceKey<PermissionService>("permission.service");
export const SandboxServiceKey = defineServiceKey<SandboxService>("sandbox.service");
export const PluginManagerKey = defineServiceKey<PluginManagerService>("plugin.manager");
export const HookServiceKey = defineServiceKey<HookService>("runtime.hooks");
