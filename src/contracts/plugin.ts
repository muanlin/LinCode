/**
 * LinCode - 插件契约 (Plugin Contract)
 *
 * 对应 docs/PLUGIN_CONTRACT.md：
 * 定义插件元数据、类型化服务键 (ServiceKey)、上下文 (PluginContext) 与生命周期状态。
 */

export const PLUGIN_API_VERSION = "1.0";

export type PluginLifecycleState =
  | "registered"
  | "dormant"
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
  effect(
    callback: (signal: AbortSignal) => Disposer | void | Promise<Disposer | void>
  ): Disposer;
  /**
   * 空间可组合性（Reactive Coeffects）：声明局部服务依赖子作用域。
   * 当所需服务全部就绪时激活回调；任一依赖卸载时立即回滚该子作用域副作用，待恢复后重新激活。
   */
  inject(
    keys: readonly ServiceKey<unknown>[],
    callback: (ctx: PluginContext) => Disposer | void | Promise<Disposer | void>
  ): Disposer;
  /**
   * 在当前插件作用域内挂载子插件；父插件卸载或休眠时自动级联卸载该子插件。
   */
  plugin<TConfig = unknown>(
    definition: PluginDefinition<TConfig>,
    config?: unknown
  ): Disposer;
  on<TPayload>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>
  ): Disposer;
  emit<TPayload>(event: string, payload: TPayload): Promise<void>;
  /** 读取热重载前保存的运行态快照（仅在 reload 重建周期内可用） */
  getRestoredState?<T = unknown>(): T | undefined;
  /** 注册热重载前导出运行态快照的回调（随 PluginScope 自动清理） */
  onSaveState?(saver: () => Promise<unknown> | unknown): Disposer;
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
  saveState?(): Promise<unknown> | unknown;
}
