/**
 * LinCode - P1-4 练习：类型安全的异步事件总线 (EventBus) & Disposer
 *
 * 为什么在进入 Agent 前练习这个？
 * 在后续 P4「插件微内核」中，插件通过 `on(event, handler)` 订阅生命周期事件，
 * 并返回一个 `Disposer` 清理函数；插件卸载或初始化失败回滚时，必须保证：
 * 1. 取消监听后不再收到事件；
 * 2. 清理函数可安全重复调用（幂等，不同于 C 语言 double-free 会崩溃）；
 * 3. 单个监听器的异步异常不会造成未处理的 Promise 拒绝，也不影响其他监听器。
 */

export type Disposer = () => void;
export type Listener<TPayload> = (payload: TPayload) => void | Promise<void>;

export interface EmitResult {
  total: number;
  succeeded: number;
  errors: Error[];
}

export class EventBus<TEvents extends Record<string, unknown>> {
  private readonly listeners = new Map<keyof TEvents, Set<Listener<never>>>();

  /**
   * 订阅指定事件，返回一个幂等的取消订阅函数 (Disposer)。
   * 同一事件下重复注册同一个函数引用会被去重（Set 语义）。
   */
  on<K extends keyof TEvents>(event: K, listener: Listener<TEvents[K]>): Disposer {
    let bucket = this.listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(event, bucket);
    }
    const targetBucket = bucket;

    const stored = listener as Listener<never>;
    targetBucket.add(stored);

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;
      targetBucket.delete(stored);
      if (targetBucket.size === 0) {
        this.listeners.delete(event);
      }
    };
  }

  /**
   * 查询当前事件的活跃监听器数量
   */
  listenerCount<K extends keyof TEvents>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }

  /**
   * 触发事件并等待所有监听器完成（无论成功或失败），不会产生未捕获的 Promise 拒绝
   */
  async emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): Promise<EmitResult> {
    const bucket = this.listeners.get(event);
    if (!bucket || bucket.size === 0) {
      return { total: 0, succeeded: 0, errors: [] };
    }

    // 拍平快照，防止监听器在回调内部调用 dispose() 影响当前遍历
    const snapshot = Array.from(bucket) as Array<Listener<TEvents[K]>>;
    const settled = await Promise.allSettled(
      snapshot.map((fn) => Promise.resolve().then(() => fn(payload)))
    );

    const errors: Error[] = [];
    let succeeded = 0;

    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        succeeded += 1;
      } else {
        const err =
          outcome.reason instanceof Error
            ? outcome.reason
            : new Error(String(outcome.reason));
        errors.push(err);
      }
    }

    return {
      total: snapshot.length,
      succeeded,
      errors
    };
  }
}
