/**
 * LinCode Official Plugin (cli-tui) - 执行轨迹采集与视图 (Trajectory)
 *
 * 按会话记录每一轮 Turn -> Step 的提示词构建、模型响应、工具调用与审批决策轨迹，
 * 并支持从持久化历史消息回放基础轨迹。
 */

import type { ChatMessage, ModelUsage } from "../../contracts/model.ts";
import type { DialogOption, DialogService } from "../../contracts/services.ts";
import type { TuiRenderer } from "./renderer.ts";

export interface TrajectoryPolicyDecision {
  mode: string;
  permissionMode: string;
  decision: "allow" | "deny";
  reason?: string | undefined;
}

export interface TrajectoryToolEntry {
  callId: string;
  name: string;
  rawArguments: string;
  policy?: TrajectoryPolicyDecision | undefined;
  ok?: boolean | undefined;
  outputPreview?: string | undefined;
}

export interface TrajectoryStep {
  step: number;
  promptInfo?:
    | {
        messageCount: number;
        systemPrompts: readonly string[];
        toolNames: readonly string[];
      }
    | undefined;
  replyPreview?: string | undefined;
  usage?: ModelUsage | undefined;
  tools: TrajectoryToolEntry[];
}

export interface TrajectoryTurn {
  turnIndex: number;
  userInput: string;
  startedAt: string;
  status: "running" | "completed" | "cancelled" | "budget_exhausted" | "error";
  steps: TrajectoryStep[];
  source: "live" | "history";
}

function truncateLine(text: string, max = 72): string {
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
    payload: { step: number; replyPreview: string; usage?: ModelUsage | undefined }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    step.replyPreview = payload.replyPreview;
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
    payload: { callId: string; ok: boolean; outputPreview: string }
  ): void {
    const step = this.getCurrentStep(sessionId);
    if (!step) {
      return;
    }
    const target = [...step.tools].reverse().find((t) => t.callId === payload.callId);
    if (target) {
      target.ok = payload.ok;
      target.outputPreview = payload.outputPreview;
    }
  }

  onTurnEnd(
    sessionId: string,
    status: "completed" | "cancelled" | "budget_exhausted" | "error"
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
        replyPreview: msg.content.slice(0, 160),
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
        target.ok = !msg.content.startsWith("错误:") && !msg.content.startsWith("策略拒绝");
        target.outputPreview = msg.content.slice(0, 120);
      }
    }
  }

  return turns;
}

function buildStepDetailLines(turn: TrajectoryTurn, step: TrajectoryStep): string[] {
  const lines: string[] = [
    `Turn #${turn.turnIndex} · Step ${step.step} (${turn.source === "live" ? "实时采集" : "历史回放"})`,
    `用户输入: ${truncateLine(turn.userInput, 96)}`,
    ""
  ];

  lines.push("── 提示词 (Prompt) ──────────────────────────");
  if (step.promptInfo) {
    lines.push(`上下文消息数: ${step.promptInfo.messageCount}  可用工具数: ${step.promptInfo.toolNames.length}`);
    for (let i = 0; i < step.promptInfo.systemPrompts.length; i += 1) {
      lines.push(`  [System #${i + 1}] ${truncateLine(step.promptInfo.systemPrompts[i]!, 86)}`);
    }
  } else {
    lines.push("  (无 Prompt 快照)");
  }
  lines.push("");

  lines.push("── 模型响应 (Model) ─────────────────────────");
  lines.push(`  输出摘要: ${step.replyPreview ? truncateLine(step.replyPreview, 86) : "(仅工具调用)"}`);
  if (step.usage) {
    lines.push(
      `  Tokens  : prompt=${step.usage.promptTokens}, completion=${step.usage.completionTokens}`
    );
  }
  lines.push("");

  lines.push(`── 工具调用与审批轨迹 (${step.tools.length}) ────────────────`);
  if (step.tools.length === 0) {
    lines.push("  (本步未调用工具)");
  } else {
    for (const tool of step.tools) {
      const status = tool.ok === undefined ? "pending" : tool.ok ? "ok" : "error";
      lines.push(`  • ${tool.name} [${status}]  args: ${truncateLine(tool.rawArguments, 64)}`);
      if (tool.policy) {
        const reasonText = tool.policy.reason ? ` — ${truncateLine(tool.policy.reason, 64)}` : "";
        lines.push(
          `    审批: ${tool.policy.decision} (${tool.policy.mode}/${tool.policy.permissionMode})${reasonText}`
        );
      }
      if (tool.outputPreview !== undefined) {
        lines.push(`    输出: ${truncateLine(tool.outputPreview, 72)}`);
      }
    }
  }

  return lines;
}

export function openTrajectoryModal(
  dialog: DialogService,
  sessionId: string,
  turns: readonly TrajectoryTurn[]
): void {
  if (turns.length === 0) {
    dialog.openModal({
      title: "执行轨迹 (Trajectory)",
      subtitle: `会话: ${sessionId}`,
      lines: ["当前会话暂无执行轨迹记录。发送一条消息后再使用 /trajectory 查看。"],
      footerHint: "Esc 关闭"
    });
    return;
  }

  const itemMap = new Map<string, { turn: TrajectoryTurn; step: TrajectoryStep }>();
  const items: DialogOption[] = [];

  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t]!;
    for (let s = turn.steps.length - 1; s >= 0; s -= 1) {
      const step = turn.steps[s]!;
      const id = `${turn.turnIndex}:${step.step}`;
      itemMap.set(id, { turn, step });
      const toolSummary =
        step.tools.length > 0
          ? step.tools.map((x) => `${x.name}${x.policy ? `(${x.policy.decision})` : ""}`).join(", ")
          : "无工具调用";
      items.push({
        id,
        label: `Turn #${turn.turnIndex} · Step ${step.step} — ${truncateLine(turn.userInput, 36)}`,
        description: `工具: ${truncateLine(toolSummary, 56)}`,
        badge: turn.status
      });
    }
  }

  if (items.length === 0) {
    dialog.openModal({
      title: "执行轨迹 (Trajectory)",
      subtitle: `会话: ${sessionId}`,
      lines: ["当前轮次尚未生成推理步骤。"],
      footerHint: "Esc 关闭"
    });
    return;
  }

  dialog.openModal({
    title: "执行轨迹 (Trajectory)",
    subtitle: `会话: ${sessionId} · 共 ${turns.length} 轮 / ${items.length} 步`,
    searchable: true,
    items,
    footerHint: "↑/↓ 选择步骤 · Enter 检视 Prompt/工具/审批详情 · Esc 关闭",
    onSelect: (selected) => {
      const entry = itemMap.get(selected.id);
      if (!entry) {
        return;
      }
      const openFn = dialog.pushModal ?? dialog.openModal;
      openFn({
        title: `轨迹详情 · Turn #${entry.turn.turnIndex} Step ${entry.step.step}`,
        lines: buildStepDetailLines(entry.turn, entry.step),
        footerHint: "Esc 返回步骤列表"
      });
    }
  });
}

export function renderTrajectoryText(
  renderer: TuiRenderer,
  sessionId: string,
  turns: readonly TrajectoryTurn[]
): void {
  if (turns.length === 0) {
    renderer.renderInfo(`会话 '${sessionId}' 暂无执行轨迹记录。`);
    return;
  }
  renderer.renderInfoRaw("");
  renderer.renderInfoRaw(`执行轨迹 [${sessionId}] (共 ${turns.length} 轮):`);
  for (const turn of turns) {
    renderer.renderInfoRaw(
      `  Turn #${turn.turnIndex} [${turn.status}] (${turn.source}): ${truncateLine(turn.userInput, 64)}`
    );
    for (const step of turn.steps) {
      const toolPart =
        step.tools.length > 0
          ? step.tools
              .map((t) => `${t.name}:${t.policy?.decision ?? (t.ok === false ? "err" : "ok")}`)
              .join(", ")
          : "无工具";
      const promptCount = step.promptInfo ? `msgs=${step.promptInfo.messageCount}` : "history";
      renderer.renderInfoRaw(`    Step ${step.step} (${promptCount}) -> [${toolPart}]`);
    }
  }
  renderer.renderInfoRaw("");
}
