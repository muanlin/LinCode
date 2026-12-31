/**
 * LinCode - 循环守卫插件 (loop-guard)
 *
 * 当模型以完全相同的参数连续重复调用同一个工具却没有进展时，提醒它检查上一次结果、
 * 换一种方法或结束任务。提醒只是建议，不会拦截任何调用。
 * - 新的用户消息会清零计数，全新的指令不会被当成循环；
 * - 等待类工具（提问、等待后台任务等）调用成功后结束当前计数；
 * - 待办、计划类工具的穿插更新不参与计数，也不会掩盖循环。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { AgentInstructionRegistryKey } from "../contracts/services.ts";
import { stableJsonStringify } from "../runtime/tool-signature.ts";

export interface LoopGuardConfig {
  /** 触发提醒的连续重复次数 */
  thresholds: number[];
  /** 不跟踪的工具：既不计数也不重置 */
  exclude: string[];
  /** 这些工具调用成功后结束当前计数（自身不计数） */
  restartCountAfter: string[];
  /** 详细提醒中最多展示的参数字符数 */
  argumentsPreviewChars: number;
}

const DEFAULT_THRESHOLDS = [3, 5, 8];
const DEFAULT_EXCLUDE = ["update_plan"];
const DEFAULT_RESTART_AFTER = ["question", "wait_for_job"];
const DEFAULT_PREVIEW_CHARS = 500;

function parseStringList(raw: unknown, field: string, fallback: string[]): string[] {
  if (raw === undefined) {
    return [...fallback];
  }
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.trim() !== "")) {
    throw new Error(`配置格式非法: loop-guard.${field} 必须是非空字符串数组`);
  }
  return raw.map((item) => item.trim());
}

/** 键顺序无关的稳定序列化，使 {a:1,b:2} 与 {b:2,a:1} 视为同一调用 */
export { stableJsonStringify as stableStringify };

/** 创建循环守卫插件 (`loop-guard`) */
export function createLoopGuardPlugin(): PluginDefinition<LoopGuardConfig> {
  return definePlugin({
    id: "loop-guard",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "重复调用循环守卫",
    description: "检测连续相同参数工具调用并注入纠偏提醒。",
    category: "core",
    requires: [AgentInstructionRegistryKey],

    validateConfig(raw: unknown): LoopGuardConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const thresholdsRaw = r["thresholds"] ?? DEFAULT_THRESHOLDS;
      if (
        !Array.isArray(thresholdsRaw) ||
        thresholdsRaw.length === 0 ||
        !thresholdsRaw.every((item) => typeof item === "number" && Number.isInteger(item) && item >= 2)
      ) {
        throw new Error("配置格式非法: loop-guard.thresholds 必须是不小于 2 的整数数组，且不能为空");
      }
      const thresholds = (thresholdsRaw as number[]).map((item) => item);
      if (new Set(thresholds).size !== thresholds.length) {
        throw new Error("配置格式非法: loop-guard.thresholds 不能包含重复值");
      }
      const previewRaw = r["argumentsPreviewChars"];
      if (
        previewRaw !== undefined &&
        (typeof previewRaw !== "number" || !Number.isInteger(previewRaw) || previewRaw < 50)
      ) {
        throw new Error("配置格式非法: loop-guard.argumentsPreviewChars 必须是不小于 50 的整数");
      }
      return {
        thresholds: thresholds.sort((a, b) => a - b),
        exclude: parseStringList(r["exclude"], "exclude", DEFAULT_EXCLUDE),
        restartCountAfter: parseStringList(r["restartCountAfter"], "restartCountAfter", DEFAULT_RESTART_AFTER),
        argumentsPreviewChars: typeof previewRaw === "number" ? previewRaw : DEFAULT_PREVIEW_CHARS
      };
    },

    activate(ctx, config) {
      const exclude = new Set(config.exclude);
      const restartAfter = new Set(config.restartCountAfter);
      interface GuardSessionState {
        currentSignature: string | undefined;
        repeatCount: number;
        pendingReminder: string | undefined;
      }
      const sessionStates = new Map<string, GuardSessionState>();
      const getState = (sessionId?: string): GuardSessionState => {
        const key = sessionId ?? "default";
        let state = sessionStates.get(key);
        if (!state) {
          state = { currentSignature: undefined, repeatCount: 0, pendingReminder: undefined };
          sessionStates.set(key, state);
        }
        return state;
      };

      const reset = (sessionId?: string): void => {
        const state = sessionStates.get(sessionId ?? "default");
        if (state) {
          state.currentSignature = undefined;
          state.repeatCount = 0;
        }
      };

      ctx.onDispose(ctx.on<{ sessionId?: string }>("agent:turn:start", (ev) => reset(ev?.sessionId)));
      ctx.onDispose(ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        sessionStates.delete(ev?.sessionId ?? "default");
      }));

      ctx.onDispose(
        ctx.on<{
          sessionId?: string;
          callId: string;
          toolName: string;
          args: Record<string, unknown>;
          ok: boolean;
          executed: boolean;
        }>("agent:tool:result", (ev) => {
          if (exclude.has(ev.toolName)) {
            return;
          }
          if (restartAfter.has(ev.toolName) && ev.ok) {
            reset(ev.sessionId);
            return;
          }
          const state = getState(ev.sessionId);
          const signature = `${ev.toolName}\n${stableJsonStringify(ev.args)}`;
          if (signature === state.currentSignature) {
            state.repeatCount += 1;
          } else {
            state.currentSignature = signature;
            state.repeatCount = 1;
          }
          if (!config.thresholds.includes(state.repeatCount)) {
            return;
          }
          const detailed = state.repeatCount > config.thresholds[0]!;
          const preview = stableJsonStringify(ev.args).slice(0, config.argumentsPreviewChars);
          state.pendingReminder = detailed
            ? [
                `[循环提醒] 你已连续 ${state.repeatCount} 次以完全相同的参数调用工具 "${ev.toolName}"：${preview}`,
                "重复同样的调用通常不会带来新结果。请先检查上一次的返回内容，然后换一种方法、补充更多信息，或向用户说明遇到的阻碍并结束当前步骤。"
              ].join("\n")
            : `[循环提醒] 你已连续 ${state.repeatCount} 次以相同的参数调用工具 "${ev.toolName}"。请先分析上一次的结果，再决定是否真的需要再次调用。`;
        })
      );

      ctx.onDispose(
        ctx.get(AgentInstructionRegistryKey).register({
          id: "loop-guard",
          contribute(input) {
            const state = sessionStates.get(input.sessionId ?? "default");
            const reminder = state?.pendingReminder;
            if (state) {
              state.pendingReminder = undefined;
            }
            if (reminder === undefined) {
              return [];
            }
            return [reminder];
          }
        })
      );

      ctx.onDispose(ctx.on<{ sessionId?: string }>("agent:turn:end", (ev) => {
        const state = sessionStates.get(ev?.sessionId ?? "default");
        if (state) {
          state.pendingReminder = undefined;
        }
      }));
    }
  });
}
