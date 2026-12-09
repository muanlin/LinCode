import { AsyncLocalStorage } from "node:async_hooks";

interface SessionTurn {
  changes: Array<() => Promise<unknown>>;
  finishing: boolean;
}

/** Keeps the active session stable through a turn, including tool and event callbacks. */
export class SessionActivity {
  private readonly context = new AsyncLocalStorage<SessionTurn>();
  private readonly onDeferredError: (error: unknown) => void;
  private turn: SessionTurn | undefined;
  private mutating = false;

  constructor(onDeferredError: (error: unknown) => void) {
    this.onDeferredError = onDeferredError;
  }

  async withTurn<T>(run: () => Promise<T>): Promise<T> {
    if (this.turn) {
      throw new Error("当前会话已有运行中的对话回合");
    }
    this.assertCanMutate();
    const turn: SessionTurn = { changes: [], finishing: false };
    this.turn = turn;
    try {
      return await this.context.run(turn, async () => {
        try {
          return await run();
        } finally {
          turn.finishing = true;
          for (const change of turn.changes) {
            try {
              await change();
            } catch (error) {
              this.onDeferredError(error);
            }
          }
        }
      });
    } finally {
      this.turn = undefined;
    }
  }

  defer(change: () => Promise<unknown>): boolean {
    const turn = this.context.getStore();
    if (!turn || turn !== this.turn || turn.finishing) {
      return false;
    }
    turn.changes.push(change);
    return true;
  }

  assertCanMutate(allowWithinTurn = false): void {
    if (
      this.mutating ||
      (this.turn && (
        this.context.getStore() !== this.turn ||
        (!this.turn.finishing && !allowWithinTurn)
      ))
    ) {
      throw new Error("当前会话正在运行或切换，请等待当前操作结束");
    }
  }

  async mutate<T>(run: () => Promise<T>, allowWithinTurn = false): Promise<T> {
    this.assertCanMutate(allowWithinTurn);
    this.mutating = true;
    try {
      return await run();
    } finally {
      this.mutating = false;
    }
  }
}
