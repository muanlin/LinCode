/**
 * LinCode - 运行时事件总线 (RuntimeEventBus)
 *
 * 提供基于快照的异步隔离事件派发与幂等注销句柄。
 */

import type { Disposer } from "../contracts/plugin.ts";

export type EventListener = (payload: unknown) => void | Promise<void>;

export class RuntimeEventBus {
  private readonly buckets = new Map<string, Set<EventListener>>();

  subscribe<TPayload>(
    event: string,
    listener: (payload: TPayload) => void | Promise<void>
  ): Disposer {
    let bucket = this.buckets.get(event);
    if (!bucket) {
      bucket = new Set();
      this.buckets.set(event, bucket);
    }
    const targetBucket = bucket;
    const wrapped = listener as EventListener;
    targetBucket.add(wrapped);

    let disposed = false;
    return () => {
      if (disposed) {
        return;
      }
      disposed = true;
      targetBucket.delete(wrapped);
      if (targetBucket.size === 0) {
        this.buckets.delete(event);
      }
    };
  }

  async emit<TPayload>(event: string, payload: TPayload): Promise<void> {
    const bucket = this.buckets.get(event);
    if (!bucket || bucket.size === 0) {
      return;
    }
    const snapshot = Array.from(bucket);
    await Promise.allSettled(
      snapshot.map((fn) => Promise.resolve().then(() => fn(payload)))
    );
  }

  listenerCount(event: string): number {
    return this.buckets.get(event)?.size ?? 0;
  }
}
