/**
 * LinCode - 插件契约 (Plugin Contract)
 *
 * 对应 docs/PLUGIN_CONTRACT.md：
 * 定义插件元数据、类型化服务键 (ServiceKey)、上下文 (PluginContext) 与生命周期状态。
 */

export const PLUGIN_API_VERSION = "1.0";

export type PluginLifecycleState =
  | "registered"
  | "activating"
  | "active"
  | "stopping"
  | "disposed"
  | "failed";

export type Disposer = () => void | Promise<void>;

export interface ServiceKey<T> {
  readonly id: string;
  readonly __type?: T;
}

export function defineServiceKey<T>(id: string): ServiceKey<T> {
  return { id };
}

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PluginContext {
  readonly pluginId: string;
  readonly signal: AbortSignal;
  readonly logger: PluginLogger;

  get<T>(key: ServiceKey<T>): T;
  has<T>(key: ServiceKey<T>): boolean;
  getOptional<T>(key: ServiceKey<T>): T | undefined;
  provide<T>(key: ServiceKey<T>, implementation: T): Disposer;
  onDispose(disposer: Disposer): Disposer;
  effect(callback: () => Disposer | void): Disposer;
  on<TPayload>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>
  ): Disposer;
  emit<TPayload>(event: string, payload: TPayload): Promise<void>;
}

export interface PluginDefinition<TConfig = unknown> {
  readonly id: string;
  readonly version: string;
  readonly apiVersion: string;
  readonly provides?: readonly ServiceKey<unknown>[] | undefined;
  readonly requires?: readonly ServiceKey<unknown>[] | undefined;
  readonly optionalRequires?: readonly ServiceKey<unknown>[] | undefined;

  validateConfig?(rawConfig: unknown): TConfig;
  activate(ctx: PluginContext, config: TConfig): Promise<void> | void;
  start?(): Promise<void> | void;
  stop?(): Promise<void> | void;
}
