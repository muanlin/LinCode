/**
 * LinCode Official Plugin (cli-tui)
 *
 * 官方第一个可交互命令行窗口插件：
 * - TTY 下自动进入 Alternate Screen Buffer，接管独立全屏视口与 Raw Mode 键盘输入
 * - 顶部状态栏 + 中部可滚动对话/工具卡片区 + 底部固定输入栏与状态栏
 * - 退出时自动恢复原 PowerShell 终端现场与光标状态
 */

import { createInterface, type Interface } from "node:readline/promises";
import { stdin as defaultInput, stdout as defaultOutput } from "node:process";
import type { ModelUsage } from "../../contracts/model.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  SessionServiceKey,
  ToolRegistryKey
} from "../../contracts/services.ts";
import { handleSlashCommand } from "./commands.ts";
import { RawTuiInput } from "./input.ts";
import { TuiRenderer, type TuiOutput } from "./renderer.ts";

export interface CliTuiPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
  output?: TuiOutput | undefined;
  useColor?: boolean | undefined;
}

export function createCliTuiPlugin(options: CliTuiPluginOptions = {}): PluginDefinition {
  let rl: Interface | undefined;
  let rawInput: RawTuiInput | undefined;
  let resizeHandler: (() => void) | undefined;
  let running = false;
  let activeTurnController: AbortController | undefined;

  const tuiOut: TuiOutput = options.output ?? {
    get isTTY() {
      return Boolean(defaultOutput.isTTY);
    },
    get columns() {
      return defaultOutput.columns ?? 80;
    },
    get rows() {
      return defaultOutput.rows ?? 24;
    },
    write(text: string) {
      defaultOutput.write(text);
    }
  };

  return {
    id: "cli-tui",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey, SessionServiceKey],

    activate(ctx) {
      const runner = ctx.get(AgentRunnerKey);
      const model = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);
      const session = ctx.get(SessionServiceKey);
      const renderer = new TuiRenderer(tuiOut, options.useColor);

      const cleanup = (): void => {
        running = false;
        activeTurnController?.abort();
        if (resizeHandler) {
          defaultOutput.off("resize", resizeHandler);
          resizeHandler = undefined;
        }
        rawInput?.stop();
        rawInput = undefined;
        rl?.close();
        rl = undefined;
        renderer.dispose();
      };

      ctx.on<{ step: number }>("agent:step:start", (ev) => {
        renderer.startThinking(ev.step);
      });

      ctx.on<{ delta: string; step: number }>("agent:text:delta", (ev) => {
        renderer.onTextDelta(ev.delta);
      });

      ctx.on<{ callId: string; name: string; rawArguments?: string }>(
        "agent:tool:start",
        (ev) => {
          renderer.onToolStart(ev.callId, ev.name, ev.rawArguments);
        }
      );

      ctx.on<{ callId: string; name: string; ok: boolean; outputPreview?: string }>(
        "agent:tool:end",
        (ev) => {
          renderer.onToolEnd(ev.callId, ev.name, ev.ok, ev.outputPreview);
        }
      );

      ctx.on<{
        status: "completed" | "budget_exhausted" | "cancelled";
        steps: number;
        toolCallsExecuted: number;
        usage?: ModelUsage;
      }>("agent:turn:end", (ev) => {
        renderer.onTurnEnd(ev);
      });

      ctx.onDispose(() => {
        cleanup();
      });

      const executeUserInput = async (rawLine: string): Promise<"continue" | "exit"> => {
        const trimmed = rawLine.trim();
        if (trimmed === "") {
          return "continue";
        }

        if (trimmed.startsWith("/")) {
          const outcome = handleSlashCommand(trimmed, {
            renderer,
            model,
            tools,
            session,
            cwd: process.cwd()
          });
          return outcome === "exit" ? "exit" : "continue";
        }

        renderer.appendUserMessage(trimmed);

        const turnController = new AbortController();
        activeTurnController = turnController;
        const onStop = (): void => turnController.abort();
        ctx.signal.addEventListener("abort", onStop, { once: true });

        renderer.beginTurn();
        try {
          await runner.runTurn(trimmed, turnController.signal);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (turnController.signal.aborted) {
            renderer.renderWarning("已取消当前生成。");
          } else {
            renderer.renderError(msg);
          }
        } finally {
          activeTurnController = undefined;
          ctx.signal.removeEventListener("abort", onStop);
        }
        return "continue";
      };

      this.start = () => {
        running = true;

        // 真实 TTY 模式：进入独立 Alternate Screen Buffer + Raw Mode
        if (tuiOut.isTTY && defaultInput.isTTY && !options.output) {
          renderer.enterAltScreen();
          renderer.renderBanner({
            modelName: model.name,
            cwd: process.cwd(),
            toolNames: tools.list().map((t) => t.name),
            sessionCount: session.getHistory().length
          });

          resizeHandler = (): void => {
            renderer.renderViewport();
          };
          defaultOutput.on("resize", resizeHandler);

          const shutdownGracefully = async (): Promise<void> => {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          };

          rawInput = new RawTuiInput(defaultInput, {
            isBusy: () => activeTurnController !== undefined,
            onChange: (text, cursor) => {
              renderer.setInputState(text, cursor);
            },
            onScroll: (deltaLines) => {
              renderer.scrollBy(deltaLines);
            },
            onClear: () => {
              renderer.clearScreen();
            },
            onInterrupt: () => {
              if (activeTurnController && !activeTurnController.signal.aborted) {
                activeTurnController.abort();
                return;
              }
              void shutdownGracefully();
            },
            onSubmit: (line) => {
              void (async () => {
                const next = await executeUserInput(line);
                if (next === "exit" || !running || ctx.signal.aborted) {
                  await shutdownGracefully();
                }
              })();
            }
          });
          rawInput.start();
          return;
        }

        // 非 TTY 降级模式：使用 readline 线性输出
        rl = createInterface({
          input: defaultInput,
          output: defaultOutput,
          terminal: false
        });

        rl.on("SIGINT", () => {
          if (activeTurnController && !activeTurnController.signal.aborted) {
            activeTurnController.abort();
            return;
          }
          running = false;
          renderer.renderInfo("正在退出 LinCode...");
          rl?.close();
        });

        renderer.renderBanner({
          modelName: model.name,
          cwd: process.cwd(),
          toolNames: tools.list().map((t) => t.name),
          sessionCount: session.getHistory().length
        });

        void (async () => {
          try {
            while (running && !ctx.signal.aborted) {
              renderer.renderPromptHeader();
              const line = await rl.question(renderer.getPromptPrefix());
              const next = await executeUserInput(line);
              if (next === "exit") {
                break;
              }
            }
          } catch {
            // readline 被关闭或信号中断时正常退出循环
          } finally {
            cleanup();
            if (options.onExit) {
              await options.onExit();
            }
          }
        })();
      };
    },

    stop() {
      running = false;
      activeTurnController?.abort();
      rawInput?.stop();
      rl?.close();
    }
  };
}
