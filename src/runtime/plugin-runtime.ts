/**
 * LinCode - 插件微内核运行时 (PluginRuntime)
 *
 * 职责：
 * 1. 配置校验与依赖图拓扑装配（全有或全无启动）
 * 2. 隔离的 PluginContext（受限的服务获取/提供、Scope 绑定、事件订阅）
 * 3. 激活失败逆序回滚与停机有序卸载（消费者先停、提供者后释放）
 */

import type {
  Disposer,
  PluginContext,
  PluginDefinition,
  PluginLifecycleState,
  PluginLogger,
  ServiceKey
} from "../contracts/plugin.ts";
import { resolveActivationOrder, type PluginRegistration } from "./dependency-graph.ts";
import { PluginScope } from "./scope.ts";

interface ServiceRecord {
  ownerId: string;
  implementation: unknown;
}

interface ManagedPlugin {
  plugin: PluginDefinition;
  scope: PluginScope;
  controller: AbortController;
  state: PluginLifecycleState;
}

export interface ShutdownResult {
  errors: Error[];
}

export class PluginRuntime {
  private readonly services = new Map<string, ServiceRecord>();
  private readonly eventListeners = new Map<string, Set<(payload: unknown) => void | Promise<void>>>();
  private readonly managed = new Map<string, ManagedPlugin>();
  private activationOrder: ManagedPlugin[] = [];
  private shutdownPromise: Promise<ShutdownResult> | undefined;
  private readonly loggerFactory: (pluginId: string) => PluginLogger;

  constructor(loggerFactory?: (pluginId: string) => PluginLogger) {
    this.loggerFactory =
      loggerFactory ??
      ((pluginId: string): PluginLogger => ({
        info: (msg) => console.log(`[${pluginId}] ${msg}`),
        warn: (msg) => console.warn(`[${pluginId}] ${msg}`),
        error: (msg) => console.error(`[${pluginId}] ${msg}`)
      }));
  }

  getState(pluginId: string): PluginLifecycleState | undefined {
    return this.managed.get(pluginId)?.state;
  }

  getService<T>(key: ServiceKey<T>): T {
    const record = this.services.get(key.id);
    if (!record) {
      throw new Error(`服务 '${key.id}' 未注册或已卸载`);
    }
    return record.implementation as T;
  }

  hasService(key: ServiceKey<unknown>): boolean {
    return this.services.has(key.id);
  }

  listenerCount(event: string): number {
    return this.eventListeners.get(event)?.size ?? 0;
  }

  /**
   * 校验、拓扑排序、激活并启动全部插件；任一环节失败时逆序回滚已取得资源。
   */
  async startAll(registrations: readonly PluginRegistration[]): Promise<void> {
    if (this.activationOrder.length > 0) {
      throw new Error("PluginRuntime 不支持重复调用 startAll()");
    }

    // 1. 静态检查：ID、API 版本、服务唯一性、依赖图与拓扑排序
    const ordered = resolveActivationOrder(registrations);

    // 2. 启动前校验所有插件配置（尚未执行任何插件代码）
    const validatedConfigs = new Map<string, unknown>();
    for (const reg of ordered) {
      const cfg = reg.plugin.validateConfig
        ? reg.plugin.validateConfig(reg.config)
        : reg.config;
      validatedConfigs.set(reg.plugin.id, cfg);
    }

    // 3. 按拓扑序依次激活
    const activated: ManagedPlugin[] = [];
    for (const reg of ordered) {
      const { plugin } = reg;
      const scope = new PluginScope(plugin.id);
      const controller = new AbortController();
      const entry: ManagedPlugin = {
        plugin,
        scope,
        controller,
        state: "activating"
      };
      this.managed.set(plugin.id, entry);
      activated.push(entry);

      const ctx = this.createContext(plugin, scope, controller.signal);

      try {
        await plugin.activate(ctx, validatedConfigs.get(plugin.id));

        // 核验所有声明的 provides 均已落实
        for (const providedKey of plugin.provides ?? []) {
          const rec = this.services.get(providedKey.id);
          if (!rec || rec.ownerId !== plugin.id) {
            throw new Error(
              `插件 '${plugin.id}' 声明提供 '${providedKey.id}'，但 activate() 结束时未注册该服务`
            );
          }
        }

        entry.state = "active";
      } catch (err: unknown) {
        entry.state = "failed";
        const originalMsg = err instanceof Error ? err.message : String(err);
        const rollback = await this.disposeReverse(activated);
        if (rollback.errors.length > 0) {
          const rbMsg = rollback.errors.map((e) => e.message).join("; ");
          throw new Error(
            `插件 '${plugin.id}' 激活失败: ${originalMsg}（回滚时另有错误: ${rbMsg}）`
          );
        }
        throw new Error(`插件 '${plugin.id}' 激活失败: ${originalMsg}`);
      }
    }

    this.activationOrder = activated;

    // 4. 全部激活后进入启动工作阶段
    for (const entry of this.activationOrder) {
      if (!entry.plugin.start) {
        continue;
      }
      try {
        await entry.plugin.start();
      } catch (err: unknown) {
        const originalMsg = err instanceof Error ? err.message : String(err);
        const rollback = await this.shutdown();
        if (rollback.errors.length > 0) {
          const rbMsg = rollback.errors.map((e) => e.message).join("; ");
          throw new Error(
            `插件 '${entry.plugin.id}' 启动失败: ${originalMsg}（回滚时另有错误: ${rbMsg}）`
          );
        }
        throw new Error(`插件 '${entry.plugin.id}' 启动失败: ${originalMsg}`);
      }
    }
  }

  /**
   * 有序停机：标记 stopping -> 触发取消信号 -> 逆序 stop() -> 逆序释放 Scope。
   */
  shutdown(): Promise<ShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shutdownPromise = this.disposeReverse(this.activationOrder);
    return this.shutdownPromise;
  }

  private async disposeReverse(entries: readonly ManagedPlugin[]): Promise<ShutdownResult> {
    const errors: Error[] = [];
    const reversed = [...entries].reverse();

    // 1. 先向所有插件发出停止信号，拒绝新请求并取消在途任务
    for (const entry of reversed) {
      if (entry.state === "active" || entry.state === "activating") {
        entry.state = "stopping";
      }
      entry.controller.abort();
    }

    // 2. 消费者先、提供者后调用 stop()（此时依赖服务尚未销毁）
    for (const entry of reversed) {
      if (entry.plugin.stop) {
        try {
          await entry.plugin.stop();
        } catch (err: unknown) {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }

    // 3. 消费者先、提供者后逆序释放 Scope 内资源
    for (const entry of reversed) {
      const result = await entry.scope.dispose();
      if (result.errors.length > 0) {
        errors.push(...result.errors);
        entry.state = "failed";
      } else if (entry.state !== "failed") {
        entry.state = "disposed";
      }
    }

    return { errors };
  }

  private createContext(
    plugin: PluginDefinition,
    scope: PluginScope,
    signal: AbortSignal
  ): PluginContext {
    const allowedRequires = new Set((plugin.requires ?? []).map((k) => k.id));
    const allowedOptional = new Set((plugin.optionalRequires ?? []).map((k) => k.id));
    const allowedProvides = new Set((plugin.provides ?? []).map((k) => k.id));

    return {
      pluginId: plugin.id,
      signal,
      logger: this.loggerFactory(plugin.id),

      get: <T>(key: ServiceKey<T>): T => {
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图获取未在 requires 中声明的服务 '${key.id}'`
          );
        }
        return this.getService(key);
      },

      has: <T>(key: ServiceKey<T>): boolean => {
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          return false;
        }
        return this.services.has(key.id);
      },

      getOptional: <T>(key: ServiceKey<T>): T | undefined => {
        if (!allowedRequires.has(key.id) && !allowedOptional.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图获取未在 requires/optionalRequires 中声明的服务 '${key.id}'`
          );
        }
        if (!this.services.has(key.id)) {
          return undefined;
        }
        return this.getService(key);
      },

      provide: <T>(key: ServiceKey<T>, implementation: T): Disposer => {
        if (!allowedProvides.has(key.id)) {
          throw new Error(
            `插件 '${plugin.id}' 试图提供未在 provides 中声明的服务 '${key.id}'`
          );
        }
        if (this.services.has(key.id)) {
          throw new Error(`服务 '${key.id}' 已被注册，禁止重复提供`);
        }
        this.services.set(key.id, { ownerId: plugin.id, implementation });
        return scope.add(() => {
          const current = this.services.get(key.id);
          if (current?.ownerId === plugin.id) {
            this.services.delete(key.id);
          }
        });
      },

      onDispose: (disposer: Disposer): Disposer => {
        return scope.add(disposer);
      },

      effect: (callback: () => Disposer | void): Disposer => {
        const maybeDisposer = callback();
        if (typeof maybeDisposer === "function") {
          return scope.add(maybeDisposer);
        }
        return () => {};
      },

      on: <TPayload>(
        event: string,
        listener: (payload: TPayload) => void | Promise<void>
      ): Disposer => {
        let bucket = this.eventListeners.get(event);
        if (!bucket) {
          bucket = new Set();
          this.eventListeners.set(event, bucket);
        }
        const targetBucket = bucket;
        const wrapped = listener as (payload: unknown) => void | Promise<void>;
        targetBucket.add(wrapped);

        return scope.add(() => {
          targetBucket.delete(wrapped);
          if (targetBucket.size === 0) {
            this.eventListeners.delete(event);
          }
        });
      },

      emit: async <TPayload>(event: string, payload: TPayload): Promise<void> => {
        const bucket = this.eventListeners.get(event);
        if (!bucket || bucket.size === 0) {
          return;
        }
        const snapshot = Array.from(bucket);
        await Promise.allSettled(
          snapshot.map((fn) => Promise.resolve().then(() => fn(payload)))
        );
      }
    };
  }
}
