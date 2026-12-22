import type { ModelUsage } from "../contracts/model.ts";

/** 合并已报告的用量；任一项未报告缓存量时，累计值保持未知。 */
export function addModelUsage(total: ModelUsage | undefined, next: ModelUsage): ModelUsage {
  if (!total) return { ...next };
  return {
    promptTokens: total.promptTokens + next.promptTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    totalTokens: total.totalTokens + next.totalTokens,
    ...(total.cachedPromptTokens !== undefined && next.cachedPromptTokens !== undefined
      ? { cachedPromptTokens: total.cachedPromptTokens + next.cachedPromptTokens } : {})
  };
}
