import { AsyncLocalStorage } from "node:async_hooks";

interface SessionTurn {
  changes: Array<() => Promise<unknown>>;
  finishing: boolean;
}

interface TurnContext {
  sessionId: string;
  turn: SessionTurn;
}

/** Keeps each session stable through its own turn, while allowing switching/creating other sessions. */
export class SessionActivity {
  private readonly context = new AsyncLocalStorage<TurnContext>();
  private readonly onDeferredError: (error: unknown) => void;
  private readonly turns = new Map<string, SessionTurn>();
  private readonly mutatingSessions = new Set<string>();
  private switchChain: Promise<void> = Promise.resolve();

  constructor(onDeferredError: (error: unknown) => void) {
    this.onDeferredError = onDeferredError;
  }

  getTurnSessionId(): string | undefined {
    return this.context.getStore()?.sessionId;
  }

  isTurnActive(sessionId?: string): boolean {
    if (sessionId !== undefined) {
      return this.turns.has(sessionId);
    }
    return this.turns.size > 0;
  }

  async withTurn<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    if (this.turns.has(sessionId)) {
      throw new Error("当前会话已有运行中的对话回合");
    }
    this.assertCanMutate(sessionId);
    const turn: SessionTurn = { changes: [], finishing: false };
    this.turns.set(sessionId, turn);
    try {
      return await this.context.run({ sessionId, turn }, async () => {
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
      this.turns.delete(sessionId);
    }
  }

  defer(change: () => Promise<unknown>): boolean {
    const store = this.context.getStore();
    if (!store || this.turns.get(store.sessionId) !== store.turn || store.turn.finishing) {
      return false;
    }
    store.turn.changes.push(change);
    return true;
  }

  assertCanMutate(sessionId?: string, allowWithinTurn = false): void {
    const store = this.context.getStore();
    const targetId = sessionId ?? store?.sessionId;
    if (targetId === undefined) {
      return;
    }
    if (this.mutatingSessions.has(targetId)) {
      throw new Error("当前会话正在运行或切换，请等待当前操作结束");
    }
    const activeTurn = this.turns.get(targetId);
    if (
      activeTurn &&
      (store?.sessionId !== targetId ||
        store.turn !== activeTurn ||
        (!activeTurn.finishing && !allowWithinTurn))
    ) {
      throw new Error("当前会话正在运行或切换，请等待当前操作结束");
    }
  }

  async mutate<T>(sessionId: string, run: () => Promise<T>, allowWithinTurn = false): Promise<T> {
    this.assertCanMutate(sessionId, allowWithinTurn);
    this.mutatingSessions.add(sessionId);
    try {
      return await run();
    } finally {
      this.mutatingSessions.delete(sessionId);
    }
  }

  async mutateSwitch<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.switchChain;
    let release!: () => void;
    this.switchChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await run();
    } finally {
      release();
    }
  }
}
