/**
 * LinCode - 执行轨迹记录器与历史回放重建 (TrajectoryRecorder)
 *
 * 与具体交互界面解耦，按会话记录 Turn -> Step 的提示词、模型输出、
 * 工具调用与审批决策轨迹。
 */

import { normalizeToolCallSignature } from "../runtime/tool-signature.ts";
import type { ChatMessage, ModelUsage, SubagentUsage } from "../contracts/model.ts";
import type {
  TrajectoryPolicyDecisionView,
  TrajectoryStepView,
  TrajectoryToolEntryView,
  TrajectoryTurnView
} from "../contracts/services.ts";

export type TrajectoryPolicyDecision = TrajectoryPolicyDecisionView;
export type TrajectoryToolEntry = TrajectoryToolEntryView;
export type TrajectoryStep = Omit<TrajectoryStepView, "tools"> & { tools: TrajectoryToolEntry[] };
export type TrajectoryTurn = Omit<TrajectoryTurnView, "steps"> & { steps: TrajectoryStep[] };

export function truncateTrajectoryLine(text: string, max = 72): string {
  const single = text.replace(/\r?\n/g, " ").trim();
  return single.length > max ? `${single.slice(0, max - 3)}...` : single;
}

export class TrajectoryRecorder {
  private readonly sessions = new Map<string, TrajectoryTurn[]>();

  private ensureList(sessionId: string): TrajectoryTurn[] {
    let list = this.sessions.get(sessionId);
    if (!list) {
      list = [];
      this.sessions.set(sessionId, list);
    }
    return list;
  }

  private getCurrentTurn(sessionId: string): TrajectoryTurn | undefined {
    const list = this.sessions.get(sessionId);
    return list && list.length > 0 ? list[list.length - 1] : undefined;
  }

  private getCurrentStep(sessionId: string): TrajectoryStep | undefined {
    const turn = this.getCurrentTurn(sessionId);
    if (!turn || turn.steps.length === 0) {
      return undefined;
    }
    return turn.steps[turn.steps.length - 1];
  }

  onTurnStart(sessionId: string, userInput: string): void {
    const list = this.ensureList(sessionId);
    list.push({
      turnIndex: list.length + 1,
      userInput,
      startedAt: new Date().toISOString(),
      status: "running",
      steps: [],
      source: "live"
    });
  }

  onStepStart(sessionId: string, step: number): void {
    const turn = this.getCurrentTurn(sessionId);
    if (!turn) {
      return;
    }
    turn.steps.push({ step, tools: [] });
  }

  onPromptBuilt(
    sessionId: string,
    payload: {
      step: number;
      messageCount: number;
      systemPrompts: readonly string[];
      toolNames: readonly string[];
    }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.promptInfo = {
      messageCount: payload.messageCount,
      systemPrompts: [...payload.systemPrompts],
      toolNames: [...payload.toolNames]
    };
  }

  onStepEnd(
    sessionId: string,
    payload: { step: number; modelMs?: number; replyPreview: string; usage?: ModelUsage | undefined }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.replyPreview = payload.replyPreview;
    if (payload.modelMs !== undefined) step.modelMs = payload.modelMs;
    if (payload.usage) {
      step.usage = { ...payload.usage };
    }
  }

  onToolStart(
    sessionId: string,
    payload: { callId: string; name: string; rawArguments: string }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.tools.push({
      callId: payload.callId,
      name: payload.name,
      rawArguments: payload.rawArguments
    });
  }

  onPolicyDecision(sessionId: string, payload: TrajectoryPolicyDecision & { toolName: string }): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    for (let i = step.tools.length - 1; i >= 0; i -= 1) {
      const tool = step.tools[i]!;
      if (tool.name === payload.toolName && !tool.policy) {
        tool.policy = {
          mode: payload.mode,
          permissionMode: payload.permissionMode,
          decision: payload.decision,
          reason: payload.reason
        };
        return;
      }
    }
  }

  onToolEnd(
    sessionId: string,
    payload: { callId: string; ok: boolean; durationMs?: number; executed?: boolean; outputPreview: string; outcome?: TrajectoryToolEntry["outcome"] }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    const target = [...step.tools].reverse().find((t) => t.callId === payload.callId);
    if (target) {
      target.ok = payload.ok;
      if (payload.durationMs !== undefined) target.durationMs = payload.durationMs;
      if (payload.executed !== undefined) target.executed = payload.executed;
      target.outputPreview = payload.outputPreview;
      if (payload.outcome) {
        target.outcome = { ...payload.outcome };
      }
    }
  }

  onTurnEnd(
    sessionId: string,
    status: "completed" | "cancelled" | "budget_exhausted" | "partial" | "blocked" | "error"
  ): void {
    const turn = this.getCurrentTurn(sessionId);
    if (turn) {
      turn.status = status;
    }
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  forkSession(sourceSessionId: string, targetSessionId: string): void {
    const source = this.sessions.get(sourceSessionId);
    if (!source || source.length === 0) {
      return;
    }
    this.sessions.set(targetSessionId, structuredClone(source));
  }

  getTurns(sessionId: string, fallbackHistory?: readonly ChatMessage[]): readonly TrajectoryTurn[] {
    const live = this.sessions.get(sessionId);
    if (live && live.length > 0) {
      return live;
    }
    if (fallbackHistory && fallbackHistory.length > 0) {
      return buildTrajectoryFromHistory(fallbackHistory);
    }
    return [];
  }
}

export function buildTrajectoryFromHistory(messages: readonly ChatMessage[]): TrajectoryTurn[] {
  const systemPrompts = messages
    .filter((m) => m.role === "system" && m.content.trim() !== "")
    .map((m) => m.content);

  const turns: TrajectoryTurn[] = [];
  let currentTurn: TrajectoryTurn | undefined;
  let stepNo = 0;

  for (const msg of messages) {
    if (msg.role === "system") {
      continue;
    }
    if (msg.role === "user") {
      stepNo = 0;
      currentTurn = {
        turnIndex: turns.length + 1,
        userInput: msg.content,
        startedAt: "-",
        status: "completed",
        steps: [],
        source: "history"
      };
      turns.push(currentTurn);
      continue;
    }
    if (!currentTurn) {
      continue;
    }
    if (msg.role === "assistant") {
      stepNo += 1;
      currentTurn.steps.push({
        step: stepNo,
        promptInfo:
          systemPrompts.length > 0
            ? { messageCount: messages.length, systemPrompts, toolNames: [] }
            : undefined,
        ...(msg.time ? { modelMs: Math.max(0, msg.time.end - msg.time.start) } : {}),
        replyPreview: msg.content.slice(0, 160),
        ...(msg.usage ? { usage: msg.usage } : {}),
        tools: (msg.toolCalls ?? []).map((tc) => ({
          callId: tc.id,
          name: tc.name,
          rawArguments: tc.rawArguments
        }))
      });
      continue;
    }
    if (msg.role === "tool" && msg.toolCallId) {
      const lastStep = currentTurn.steps[currentTurn.steps.length - 1];
      const target = lastStep?.tools.find((t) => t.callId === msg.toolCallId);
      if (target) {
        if (msg.time) target.durationMs = Math.max(0, msg.time.end - msg.time.start);
        if (msg.toolExecuted !== undefined) target.executed = msg.toolExecuted;
        target.ok = msg.toolStatus ? msg.toolStatus === "completed" : msg.toolOutcome
          ? msg.toolOutcome.status === "succeeded"
          : !msg.content.startsWith("错误:") && !msg.content.startsWith("策略拒绝");
        target.outputPreview = msg.content.slice(0, 120);
        if (msg.toolOutcome) {
          target.outcome = { ...msg.toolOutcome };
        }
      }
    }
  }

  return turns;
}

/** 每个模型步骤只归入一个工具组。并行工具时间相加表示工作量，不能当作墙钟耗时。 */
export function trajectoryCosts(turn: TrajectoryTurnView) {
  const seen = new Set<string>();
  const stages = new Map<string, {
    steps: number; calls: number; repeated: number; skipped: number; errors: number;
    modelMs: number; toolMs: number; prompt: number; cached: number; completion: number;
    timingKnown: boolean; usageKnown: boolean; cacheKnown: boolean;
  }>();
  for (const step of turn.steps) {
    const stage = [...new Set(step.tools.map(t => t.name))].sort().join("+") || "reply";
    const row = stages.get(stage) ?? {
      steps: 0, calls: 0, repeated: 0, skipped: 0, errors: 0, modelMs: 0, toolMs: 0,
      prompt: 0, cached: 0, completion: 0, timingKnown: true, usageKnown: true, cacheKnown: true
    };
    stages.set(stage, row);
    row.steps++;
    row.modelMs += step.modelMs ?? 0;
    row.timingKnown &&= step.modelMs !== undefined;
    row.usageKnown &&= step.usage !== undefined;
    row.prompt += step.usage?.promptTokens ?? 0;
    row.completion += step.usage?.completionTokens ?? 0;
    row.cacheKnown &&= step.usage?.cachedPromptTokens !== undefined;
    row.cached += step.usage?.cachedPromptTokens ?? 0;
    for (const tool of step.tools) {
      row.calls++;
      const key = normalizeToolCallSignature(tool);
      if (seen.has(key)) row.repeated++;
      seen.add(key);
      if (tool.ok === false) row.errors++;
      if (tool.executed === false) row.skipped++;
      row.toolMs += tool.durationMs ?? 0;
      row.timingKnown &&= tool.durationMs !== undefined;
    }
  }
  return stages;
}

export interface SubagentRoleCostSummary {
  runs: number;
  steps: number;
  toolCalls: number;
  revisions: number;
  errors: number;
  prompt: number;
  cached: number;
  completion: number;
  total: number;
  durationMs: number;
  timingKnown: boolean;
  usageKnown: boolean;
  cacheKnown: boolean;
}

/** 按角色汇总子代理开销；调用方应与主模型统计分开展示，避免重复计入。 */
export function subagentCosts(
  runs: readonly SubagentUsage[]
): Map<string, SubagentRoleCostSummary> {
  const roles = new Map<string, SubagentRoleCostSummary>();
  for (const run of runs) {
    const role = run.role.trim() || run.backend || "subagent";
    const row = roles.get(role) ?? {
      runs: 0,
      steps: 0,
      toolCalls: 0,
      revisions: 0,
      errors: 0,
      prompt: 0,
      cached: 0,
      completion: 0,
      total: 0,
      durationMs: 0,
      timingKnown: true,
      usageKnown: true,
      cacheKnown: true
    };
    roles.set(role, row);
    row.runs += 1;
    row.steps += run.steps;
    row.toolCalls += run.toolCallsExecuted;
    if (run.needsRevision === true) {
      row.revisions += 1;
    } else if (
      run.status !== "completed" &&
      run.status !== "running" &&
      run.status !== "queued"
    ) {
      row.errors += 1;
    }
    if (run.usage) {
      row.prompt += run.usage.promptTokens;
      row.completion += run.usage.completionTokens;
      row.total += run.usage.totalTokens;
      row.cached += run.usage.cachedPromptTokens ?? 0;
      row.cacheKnown &&= run.usage.cachedPromptTokens !== undefined;
      row.usageKnown &&= run.tokensPartial !== true;
    } else if (run.progressTokens !== undefined) {
      row.total += run.progressTokens;
      row.usageKnown = false;
      row.cacheKnown = false;
    } else {
      row.usageKnown = false;
      row.cacheKnown = false;
    }
    const startMs = Date.parse(run.startedAt);
    const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      row.durationMs += Math.max(0, endMs - startMs);
    } else {
      row.timingKnown = false;
    }
  }
  return roles;
}

/** 只计主工具时间区间，子任务已包含在父工具内。 */
export function toolIntervals(history: readonly ChatMessage[]) {
  const spans = history.flatMap(m => m.role === "tool" && m.toolExecuted !== false && m.time &&
    m.time.end >= m.time.start ? [m.time] : []).sort((a, b) => a.start - b.start);
  let wallMs = 0, totalMs = 0, last = 0;
  for (const { start, end } of spans) {
    wallMs += Math.max(0, end - Math.max(start, last));
    totalMs += end - start;
    last = Math.max(last, end);
  }
  return { wallMs, totalMs };
}
