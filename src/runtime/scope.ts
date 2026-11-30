/**
 * LinCode - 插件资源作用域 (Scope)
 *
 * 规则：
 * 1. 按登记顺序记录资源清理函数，释放时严格逆序 (LIFO) 调用；
 * 2. 幂等：重复调用 dispose() 返回同一个结果，不会重复释放资源；
 * 3. 容错：单个清理函数抛异常时继续释放其余资源，最终汇总错误；
 * 4. 防泄漏：Scope 已停止/释放后迟到登记的资源会立即执行清理。
 */

import type { Disposer } from "../contracts/plugin.ts";

export interface ScopeDisposeResult {
  errors: Error[];
}

interface ResourceEntry {
  disposer: Disposer;
  disposed: boolean;
}

export class PluginScope {
  readonly ownerId: string;
  private readonly entries: ResourceEntry[] = [];
  private closed = false;
  private disposePromise: Promise<ScopeDisposeResult> | undefined;
  private onManualDispose: (() => void) | undefined;

  constructor(ownerId: string) {
    this.ownerId = ownerId;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeCount(): number {
    let count = 0;
    for (const entry of this.entries) {
      if (!entry.disposed) {
        count += 1;
      }
    }
    return count;
  }

  /**
   * 登记资源清理函数，返回一个可提前手动触发且幂等的句柄。
   * 若 Scope 已关闭，则立即异步执行清理，防止迟到资源泄漏。
   */
  add(disposer: Disposer): Disposer {
    if (this.closed) {
      Promise.resolve()
        .then(() => disposer())
        .catch(() => {
          // 迟到资源清理异常不产生未处理拒绝
        });
      return () => {};
    }

    const entry: ResourceEntry = {
      disposer,
      disposed: false
    };
    this.entries.push(entry);

    return () => {
      if (entry.disposed) {
        return;
      }
      entry.disposed = true;
      return entry.disposer();
    };
  }

  /**
   * 创建绑定到当前 Scope 的子作用域；父 Scope 释放时会先逆序清理所有子作用域，
   * 手动提前释放子作用域也会同步从父作用域中注销。
   */
  fork(ownerId = `${this.ownerId}:child`): PluginScope {
    const child = new PluginScope(ownerId);
    if (this.closed) {
      void child.dispose();
      return child;
    }

    const entry: ResourceEntry = {
      disposer: async () => {
        const res = await child.dispose();
        if (res.errors.length === 1) {
          throw res.errors[0]!;
        }
        if (res.errors.length > 1) {
          throw new AggregateError(res.errors, `子作用域 '${child.ownerId}' 释放时发生多个错误`);
        }
      },
      disposed: false
    };
    this.entries.push(entry);

    child.onManualDispose = () => {
      entry.disposed = true;
    };

    return child;
  }

  /**
   * 逆序释放所有未清理的资源。重复调用返回同一 Promise。
   */
  dispose(): Promise<ScopeDisposeResult> {
    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.closed = true;
    this.onManualDispose?.();
    this.disposePromise = this.runDispose();
    return this.disposePromise;
  }

  private async runDispose(): Promise<ScopeDisposeResult> {
    const errors: Error[] = [];

    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const entry = this.entries[i];
      if (!entry || entry.disposed) {
        continue;
      }
      entry.disposed = true;
      try {
        await entry.disposer();
      } catch (err: unknown) {
        if (err instanceof AggregateError) {
          for (const inner of err.errors) {
            errors.push(inner instanceof Error ? inner : new Error(String(inner)));
          }
        } else {
          errors.push(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }

    return { errors };
  }
}
