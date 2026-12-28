/**
 * LinCode - P16 Web 审批桥接 (approval-bridge)
 *
 * Web 插件在事件派发期间接管请求。桥接负责在决策、超时、中止或卸载时结案，
 * 清理挂起记录并调用 respond。返回的 Promise 表示这次交互已经结束。
 */

import { randomUUID } from "node:crypto";
import type {
  ApprovalKind,
  ApprovalScope,
  ApprovalUiEvent,
  PermissionRuleProposal
} from "../contracts/services.ts";

export type { ApprovalScope };

export type ApprovalResolveReason = "user" | "session_memory" | "timeout" | "aborted" | "disposed";

/** 广播给 Web 前端的挂起审批视图（approval:pending 事件载荷） */
export interface PendingApprovalView {
  approvalId: string;
  sessionId?: string | undefined;
  toolName: string;
  targetScope: string;
  summary: string;
  argsHash: string;
  diffLines: readonly string[];
  kind: ApprovalKind;
  requireExplicitConfirm: boolean;
  suggestedRule?: PermissionRuleProposal | undefined;
  timeoutMs: number;
}

/** approval:resolved 事件载荷 */
export interface ApprovalResolvedEvent {
  approvalId: string;
  sessionId?: string | undefined;
  approved: boolean;
  reason: ApprovalResolveReason;
}

export interface WebApprovalBridgeOptions {
  timeoutMs: number;
  onPending: (item: PendingApprovalView) => void;
  onResolved: (ev: ApprovalResolvedEvent) => void;
}

interface PendingEntry {
  view: PendingApprovalView;
  settle: (approved: boolean, reason: ApprovalResolveReason, scope?: ApprovalScope) => void;
}

export class WebApprovalBridge {
  private readonly timeoutMs: number;
  private readonly onPending: (item: PendingApprovalView) => void;
  private readonly onResolved: (ev: ApprovalResolvedEvent) => void;
  private readonly pendingMap = new Map<string, PendingEntry>();
  private readonly sessionAlwaysAllowed = new Map<string, Set<string>>();
  private disposed = false;

  constructor(options: WebApprovalBridgeOptions) {
    this.timeoutMs = options.timeoutMs;
    this.onPending = options.onPending;
    this.onResolved = options.onResolved;
  }

  private getAllowedSet(sessionId?: string): Set<string> {
    const key = sessionId ?? "default";
    let set = this.sessionAlwaysAllowed.get(key);
    if (!set) {
      set = new Set<string>();
      this.sessionAlwaysAllowed.set(key, set);
    }
    return set;
  }

  /** 清空指定会话（或全部会话）的“始终允许”记忆 */
  clearSessionMemory(sessionId?: string): void {
    if (sessionId !== undefined) {
      this.sessionAlwaysAllowed.delete(sessionId);
    } else {
      this.sessionAlwaysAllowed.clear();
    }
  }

  /**
   * 处理 ui:approval:request 事件：登记挂起审批并返回直到结案才 resolve 的 Promise。
   * 已卸载或信号已中止时立即拒绝，不产生挂起项。
   */
  handleApprovalEvent(ev: ApprovalUiEvent, sessionId?: string): Promise<void> {
    if (this.disposed || ev.signal?.aborted) {
      ev.respond(false);
      return Promise.resolve();
    }

    if (
      !ev.request.requireExplicitConfirm &&
      !ev.request.suggestedRule &&
      this.getAllowedSet(sessionId).has(ev.request.toolName)
    ) {
      ev.respond(true);
      try {
        this.onResolved({
          approvalId: `session-${randomUUID()}`,
          ...(sessionId ? { sessionId } : {}),
          approved: true,
          reason: "session_memory"
        });
      } catch {
        // 观察者异常不影响放行
      }
      return Promise.resolve();
    }

    const approvalId = randomUUID();
    const view: PendingApprovalView = {
      approvalId,
      ...(sessionId ? { sessionId } : {}),
      toolName: ev.request.toolName,
      targetScope: ev.request.targetScope,
      summary: ev.request.summary,
      argsHash: ev.request.argsHash,
      diffLines: ev.request.diffLines ?? [],
      kind: ev.request.kind ?? "standard",
      requireExplicitConfirm: ev.request.requireExplicitConfirm === true,
      ...(ev.request.suggestedRule ? { suggestedRule: ev.request.suggestedRule } : {}),
      timeoutMs: this.timeoutMs
    };

    return new Promise<void>((resolve) => {
      let settled = false;

      const onAbort = (): void => {
        settle(false, "aborted");
      };

      const timer = setTimeout(() => {
        settle(false, "timeout");
      }, this.timeoutMs);
      // 定时器保持引用：停机时由 dispose() 统一清理，不会造成句柄泄漏

      const settle = (
        approved: boolean,
        reason: ApprovalResolveReason,
        scope?: ApprovalScope
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        ev.signal?.removeEventListener("abort", onAbort);
        this.pendingMap.delete(approvalId);
        // 必须先 respond 再 resolve：否则 approval-tui 会因未决策而默认拒绝
        if (ev.respondDecision) {
          ev.respondDecision({ approved, ...(scope ? { scope } : {}) });
        } else {
          ev.respond(approved);
        }
        try {
          this.onResolved({
            approvalId,
            ...(view.sessionId ? { sessionId: view.sessionId } : {}),
            approved,
            reason
          });
        } catch {
          // 观察者异常不阻断审批结案
        }
        resolve();
      };

      ev.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingMap.set(approvalId, { view, settle });

      // 登记后复查：避免登记与 dispose/abort 之间的竞态导致永久挂起
      if (this.disposed) {
        settle(false, "disposed");
        return;
      }
      if (ev.signal?.aborted) {
        settle(false, "aborted");
        return;
      }

      try {
        this.onPending(view);
      } catch {
        // 广播失败不影响审批等待本身
      }
    });
  }

  /** Web 端提交决策：ID 不存在或已结案返回 false */
  resolve(approvalId: string, approved: boolean, scope: ApprovalScope = "once"): boolean {
    const entry = this.pendingMap.get(approvalId);
    if (!entry) {
      return false;
    }
    if (
      approved &&
      scope === "session" &&
      !entry.view.requireExplicitConfirm &&
      !entry.view.suggestedRule
    ) {
      this.getAllowedSet(entry.view.sessionId).add(entry.view.toolName);
    }
    entry.settle(approved, "user", scope);
    return true;
  }

  listPending(sessionId?: string): PendingApprovalView[] {
    const all = [...this.pendingMap.values()].map((entry) => entry.view);
    if (sessionId === undefined) {
      return all;
    }
    return all.filter((item) => !item.sessionId || item.sessionId === sessionId);
  }

  listPendingSessionIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.pendingMap.values()) {
      if (entry.view.sessionId) {
        ids.add(entry.view.sessionId);
      }
    }
    return [...ids];
  }

  /** 幂等卸载清理：所有挂起审批以拒绝结案，绝不留下悬空 Promise */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.sessionAlwaysAllowed.clear();
    for (const entry of [...this.pendingMap.values()]) {
      entry.settle(false, "disposed");
    }
    this.pendingMap.clear();
  }
}
