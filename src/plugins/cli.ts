/**
 * LinCode - CLI 交互插件 (cli)
 *
 * 全部服务激活完成后，在 start() 中启动非阻塞 REPL 循环，退出时触发回调停机。
 */

import { createInterface, type Interface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  ToolRegistryKey
} from "../contracts/services.ts";

export interface CliPluginOptions {
  onExit?: (() => Promise<void>) | undefined;
}

export function createCliPlugin(options: CliPluginOptions = {}): PluginDefinition {
  let rl: Interface | undefined;
  let running = false;

  return {
    id: "cli",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [AgentRunnerKey, ModelProviderKey, ToolRegistryKey],

    activate(ctx) {
      const runner = ctx.get(AgentRunnerKey);
      const model = ctx.get(ModelProviderKey);
      const tools = ctx.get(ToolRegistryKey);

      ctx.on<{ callId: string; name: string }>("agent:tool:start", (ev) => {
        console.log(`  [工具] 正在执行 ${ev.name}...`);
      });

      ctx.onDispose(() => {
        running = false;
        rl?.close();
      });

      this.start = () => {
        running = true;
        rl = createInterface({ input, output });
        const toolNames = tools.list().map((t) => t.name).join(", ") || "(无)";
        console.log(`LinCode 已启动 [模型: ${model.name}] [已装配工具: ${toolNames}]`);
        console.log("提示：输入消息开始对话，输入 /exit 或按 Ctrl+C 退出。\n");

        void (async () => {
          try {
            while (running && !ctx.signal.aborted) {
              const line = await rl.question("你> ");
              const trimmed = line.trim();
              if (trimmed === "") {
                continue;
              }
              if (trimmed === "/exit") {
                console.log("再见！");
                break;
              }

              const turnController = new AbortController();
              const onStop = (): void => turnController.abort();
              ctx.signal.addEventListener("abort", onStop, { once: true });

              try {
                const res = await runner.runTurn(trimmed, turnController.signal);
                console.log(`助手> ${res.reply}\n`);
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err);
                console.error(`[错误] ${msg}\n`);
              } finally {
                ctx.signal.removeEventListener("abort", onStop);
              }
            }
          } catch {
            // readline 被关闭或信号中断时正常退出循环
          } finally {
            rl?.close();
            if (options.onExit) {
              await options.onExit();
            }
          }
        })();
      };
    },

    stop() {
      running = false;
      rl?.close();
    }
  };
}
