/**
 * LinCode - 运行模式管理插件 (mode-manager)
 *
 * 参考 OpenCode 的 Plan / Build 双模式设计：
 * - plan: 只读分析与方案规划模式（禁止修改文件、插件、客户端或执行终端命令）
 * - build: 开发与构建模式（允许修改代码、新建/修改本地插件、更新配置与执行受控终端命令）
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  CommandRegistryKey,
  ModeServiceKey,
  type ModeService,
  type RuntimeMode
} from "../contracts/services.ts";

export interface ModeManagerConfig {
  defaultMode: RuntimeMode;
}

const MODE_DESCRIPTIONS: Record<RuntimeMode, string> = {
  plan: "Plan 模式：只读分析、代码检索与方案规划（禁止修改文件、插件与执行终端命令）。",
  build: "Build 模式：开发与构建模式，允许修改文件、新建/修改本地插件、客户端与执行受控终端命令。"
};

export function createModeManagerPlugin(): PluginDefinition<ModeManagerConfig> {
  return {
    id: "mode-manager",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [CommandRegistryKey],
    provides: [ModeServiceKey],

    validateConfig(raw: unknown): ModeManagerConfig {
      if (typeof raw === "object" && raw !== null && "defaultMode" in raw) {
        const mode = (raw as { defaultMode: unknown }).defaultMode;
        if (mode === "plan" || mode === "build") {
          return { defaultMode: mode };
        }
      }
      return { defaultMode: "build" };
    },

    activate(ctx, config) {
      let currentMode: RuntimeMode = config.defaultMode;
      const listeners = new Set<(mode: RuntimeMode) => void>();

      const notify = (prev: RuntimeMode, next: RuntimeMode): void => {
        if (prev === next) {
          return;
        }
        for (const listener of [...listeners]) {
          try {
            listener(next);
          } catch {
            // 观察者异常不阻断模式切换
          }
        }
        void ctx.emit("runtime:mode:changed", { previousMode: prev, mode: next }).catch(() => {});
      };

      const service: ModeService = {
        getMode(): RuntimeMode {
          return currentMode;
        },

        setMode(mode: RuntimeMode): void {
          if (mode !== "plan" && mode !== "build") {
            throw new Error(`非法运行模式 '${String(mode)}'，仅支持 'plan' 或 'build'`);
          }
          const prev = currentMode;
          currentMode = mode;
          notify(prev, currentMode);
        },

        toggleMode(): RuntimeMode {
          const next: RuntimeMode = currentMode === "plan" ? "build" : "plan";
          service.setMode(next);
          return next;
        },

        onChange(listener: (mode: RuntimeMode) => void): Disposer {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },

        getModeDescription(mode: RuntimeMode = currentMode): string {
          return MODE_DESCRIPTIONS[mode];
        }
      };

      ctx.provide(ModeServiceKey, service);
      ctx.onDispose(() => {
        listeners.clear();
      });

      const commands = ctx.getOptional(CommandRegistryKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/mode",
            description: "查看或切换运行模式 (plan | build)",
            usage: "/mode",
            execute(cmdCtx) {
              const arg = (cmdCtx.args[0] ?? "").trim().toLowerCase();
              if (arg === "") {
                cmdCtx.io.info(`当前模式: ${currentMode} (${service.getModeDescription()})`);
                cmdCtx.io.info("用法: /mode plan | /mode build | /mode toggle (或按 Tab 切换)");
                return;
              }
              if (arg === "toggle") {
                const next = service.toggleMode();
                cmdCtx.io.info(`已切换为 ${next} 模式: ${service.getModeDescription(next)}`);
                return;
              }
              if (arg === "plan" || arg === "build") {
                service.setMode(arg);
                cmdCtx.io.info(`已切换为 ${arg} 模式: ${service.getModeDescription(arg)}`);
                return;
              }
              cmdCtx.io.warn(`未知模式 '${arg}'，请使用 plan、build 或 toggle。`);
            }
          })
        );

        ctx.onDispose(
          commands.register({
            name: "/build",
            description: "切换到 Build 模式（允许修改文件/插件/客户端与执行终端命令）",
            usage: "/build",
            execute(cmdCtx) {
              service.setMode("build");
              cmdCtx.io.info(`已切换为 build 模式: ${service.getModeDescription("build")}`);
            }
          })
        );

        ctx.onDispose(
          commands.register({
            name: "/plan",
            description: "切换到 Plan 模式（只读分析与方案规划）",
            usage: "/plan",
            execute(cmdCtx) {
              service.setMode("plan");
              cmdCtx.io.info(`已切换为 plan 模式: ${service.getModeDescription("plan")}`);
            }
          })
        );
      }
    }
  };
}
