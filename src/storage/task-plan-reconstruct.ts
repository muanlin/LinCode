/**
 * LinCode - 任务规划历史重建纯函数 (task-plan-reconstruct)
 *
 * 从 JSONL 会话消息历史中确定性还原最近一次成功的 `update_plan` 调用，
 * 避免切换历史会话或重启进程后右侧「任务规划」面板显示为空。
 */

import type { ChatMessage } from "../contracts/model.ts";
import type {
  TaskPlanSnapshot,
  TaskStepItem,
  TaskStepStatus
} from "../contracts/services.ts";

const VALID_STEP_STATUSES = new Set<TaskStepStatus>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed"
]);

function isStepStatus(value: unknown): value is TaskStepStatus {
  return typeof value === "string" && VALID_STEP_STATUSES.has(value as TaskStepStatus);
}

function isLegacyToolSuccess(msg: ChatMessage): boolean {
  if (msg.toolStatus === "completed") return true;
  if (msg.toolStatus === "error" || msg.toolStatus === "cancelled") return false;
  const trimmed = msg.content.trim();
  return (
    !trimmed.startsWith("错误") &&
    !trimmed.startsWith("参数校验失败") &&
    !trimmed.startsWith("策略拒绝") &&
    !trimmed.startsWith("[恢复提示]")
  );
}

export function reconstructTaskPlanFromMessages(
  messages: readonly ChatMessage[]
): TaskPlanSnapshot | undefined {
  if (!Array.isArray(messages) || messages.length === 0) {
    return undefined;
  }

  const okToolCallIds = new Set<string>();
  const toolEndTimes = new Map<string, number>();
  for (const msg of messages) {
    if (msg.role === "tool" && msg.toolCallId && isLegacyToolSuccess(msg)) {
      okToolCallIds.add(msg.toolCallId);
      if (msg.time && typeof msg.time.end === "number") {
        toolEndTimes.set(msg.toolCallId, msg.time.end);
      }
    }
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== "assistant" || !msg.toolCalls || msg.toolCalls.length === 0) {
      continue;
    }
    for (let j = msg.toolCalls.length - 1; j >= 0; j -= 1) {
      const tc = msg.toolCalls[j]!;
      if (tc.name !== "update_plan" || !okToolCallIds.has(tc.id)) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(tc.rawArguments);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      const record = parsed as Record<string, unknown>;
      const rawSteps = record["steps"];
      if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > 20) {
        continue;
      }
      const steps: TaskStepItem[] = [];
      let valid = true;
      for (let k = 0; k < rawSteps.length; k += 1) {
        const item = rawSteps[k];
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          valid = false;
          break;
        }
        const r = item as Record<string, unknown>;
        if (typeof r["title"] !== "string" || r["title"].trim() === "" || !isStepStatus(r["status"])) {
          valid = false;
          break;
        }
        steps.push({
          id: typeof r["id"] === "string" && r["id"].trim() !== "" ? r["id"] : `step-${k + 1}`,
          title: r["title"],
          status: r["status"],
          ...(typeof r["preview"] === "string" ? { preview: r["preview"] } : {})
        });
      }
      if (!valid || steps.length === 0) {
        continue;
      }
      const goal = typeof record["goal"] === "string" ? record["goal"] : undefined;
      const endMs = toolEndTimes.get(tc.id) ?? msg.time?.end;
      return {
        ...(goal !== undefined ? { goal } : {}),
        steps,
        updatedAt: endMs !== undefined ? new Date(endMs).toISOString() : new Date().toISOString()
      };
    }
  }
  return undefined;
}
