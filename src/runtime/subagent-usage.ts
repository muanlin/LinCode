import { AsyncLocalStorage } from "node:async_hooks";
import type { SubagentUsage } from "../contracts/model.ts";

// 调用范围随异步执行链传播。并发工具各持自己的回执，避免在全局运行表按时间猜测归属。
export const toolSubagentUsage = new AsyncLocalStorage<SubagentUsage[]>();

export function recordSubagentUsage(run: SubagentUsage): void {
  const { runId, role, backend, status, startedAt, steps, toolCallsExecuted } = run;
  toolSubagentUsage.getStore()?.push({
    runId, role, backend, status, startedAt, steps, toolCallsExecuted,
    ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.needsRevision ? { needsRevision: true } : {}),
    ...(run.tokensPartial ? { tokensPartial: true } : {}),
    ...(run.progressTokens !== undefined ? { progressTokens: run.progressTokens } : {}),
    ...(run.usage ? { usage: {
      promptTokens: run.usage.promptTokens, completionTokens: run.usage.completionTokens,
      totalTokens: run.usage.totalTokens, cachedPromptTokens: run.usage.cachedPromptTokens
    } } : {})
  });
}
