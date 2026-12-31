/**
 * LinCode - 工具实时进度上报通道 (tool-progress)
 *
 * 参照 `subagent-usage.ts` 的 AsyncLocalStorage 模式，使并发工具各持独立上报器，
 * 在不破坏既有 `execute(args, signal)` 签名的前提下向 UI 推送阶段进度。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolProgressUpdate } from "../contracts/tool.ts";

export type ToolProgressEmitter = (update: ToolProgressUpdate) => void;

export const toolProgressContext = new AsyncLocalStorage<ToolProgressEmitter>();

const MAX_STAGE_CHARS = 48;
const MAX_MESSAGE_CHARS = 240;

function normalizeProgressUpdate(update: ToolProgressUpdate): ToolProgressUpdate | undefined {
  if (!update || typeof update.message !== "string") {
    return undefined;
  }
  const message = update.message.replace(/\s+/g, " ").trim().slice(0, MAX_MESSAGE_CHARS);
  if (!message) {
    return undefined;
  }
  const stage =
    typeof update.stage === "string" && update.stage.trim() !== ""
      ? update.stage.replace(/\s+/g, " ").trim().slice(0, MAX_STAGE_CHARS)
      : undefined;
  const current =
    typeof update.current === "number" && Number.isFinite(update.current) && update.current >= 0
      ? update.current
      : undefined;
  const total =
    typeof update.total === "number" && Number.isFinite(update.total) && update.total > 0
      ? update.total
      : undefined;
  const percent =
    typeof update.percent === "number" && Number.isFinite(update.percent)
      ? Math.max(0, Math.min(100, Math.round(update.percent)))
      : undefined;

  return {
    ...(stage !== undefined ? { stage } : {}),
    message,
    ...(current !== undefined ? { current } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(percent !== undefined ? { percent } : {})
  };
}

/**
 * 供工具实现内部调用，向当前工具调用上下文上报实时阶段进度（瞬态事件，不落盘 JSONL）。
 */
export function reportToolProgress(update: ToolProgressUpdate): void {
  const store = toolProgressContext.getStore();
  if (!store) {
    return;
  }
  const normalized = normalizeProgressUpdate(update);
  if (!normalized) {
    return;
  }
  store(normalized);
}

/**
 * 创建带节流与去重的进度发射器：
 * - 相同 stage + message + current + total + percent 直接去重；
 * - stage 切换或 percent === 100 时立即放行，其余受 minIntervalMs 节流。
 */
export function createThrottledToolProgressEmitter(
  onEmit: (update: ToolProgressUpdate) => void,
  minIntervalMs = 250
): ToolProgressEmitter {
  let lastKey = "";
  let lastStage: string | undefined;
  let lastEmitMs = 0;

  return (raw: ToolProgressUpdate): void => {
    const update = normalizeProgressUpdate(raw);
    if (!update) {
      return;
    }
    const key = `${update.stage ?? ""}\0${update.message}\0${update.current ?? ""}\0${update.total ?? ""}\0${update.percent ?? ""}`;
    if (key === lastKey) {
      return;
    }
    const now = Date.now();
    const stageChanged = update.stage !== lastStage;
    const isComplete = update.percent === 100;
    if (!stageChanged && !isComplete && now - lastEmitMs < minIntervalMs) {
      return;
    }
    lastKey = key;
    lastStage = update.stage;
    lastEmitMs = now;
    onEmit(update);
  };
}
