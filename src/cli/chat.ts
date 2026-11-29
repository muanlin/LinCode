/**
 * LinCode - P2 最小 CLI 聊天入口（当前使用 MockModelProvider）
 */

import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import type { ChatMessage, ModelProvider, ModelResponse } from "../contracts/model.ts";
import { MockModelProvider } from "../model/mock-provider.ts";
import { DeepSeekProvider } from "../model/deepseek-provider.ts";
import { OpenAICompatibleProvider } from "../model/openai-compatible-provider.ts";
import { calculatorTool } from "../tools/calculator.ts";
import { createListFilesTool, createReadFileTool } from "../tools/files-read.ts";
import { runAgentTurn } from "../loop/agent-loop.ts";

/**
 * 执行单轮对话：校验输入 -> 追加用户消息 -> 请求模型 -> 追加助手回复
 */
export async function runChatTurn(
  provider: ModelProvider,
  history: ChatMessage[],
  rawInput: string,
  signal?: AbortSignal
): Promise<ModelResponse> {
  const trimmed = rawInput.trim();
  if (trimmed === "") {
    throw new Error("输入不能为空");
  }

  history.push({ role: "user", content: trimmed });

  try {
    const response = await provider.complete({
      messages: history,
      signal
    });
    history.push({ role: "assistant", content: response.content });
    return response;
  } catch (err: unknown) {
    // 失败时回滚刚追加的用户消息，避免上下文出现悬空的未应答提问
    history.pop();
    throw err;
  }
}

function readFlag(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index !== -1 ? argv[index + 1] : undefined;
}

function createProviderFromArgs(argv: string[]): ModelProvider {
  const selected = readFlag(argv, "--provider") ?? "mock";
  const modelOverride = readFlag(argv, "--model");

  if (selected === "deepseek") {
    const apiKey = process.env["DEEPSEEK_API_KEY"] ?? "";
    const baseUrl = process.env["DEEPSEEK_BASE_URL"];
    const model = modelOverride ?? process.env["DEEPSEEK_MODEL"];
    return new DeepSeekProvider({ apiKey, baseUrl, model });
  }

  if (selected === "xfyun") {
    const apiKey = process.env["XFYUN_API_KEY"] ?? "";
    const baseUrl = process.env["XFYUN_BASE_URL"] ?? "https://maas-api.cn-huabei-1.xf-yun.com/v2";
    const model = modelOverride ?? process.env["XFYUN_MODEL"] ?? "spark-x2.6-4b";
    return new OpenAICompatibleProvider({
      providerLabel: "XfyunSpark",
      apiKeyEnvName: "XFYUN_API_KEY",
      apiKey,
      baseUrl,
      model
    });
  }

  if (selected === "mock") {
    return new MockModelProvider([
      "你好！我是 LinCode 的 Mock 模型。你可以继续提问来测试多轮上下文。",
      "收到！我已经记住了你的上一句话。输入 /exit 可随时退出。"
    ]);
  }

  throw new Error(`不支持的模型提供者 '${selected}'，可选值: mock | deepseek | xfyun`);
}

async function main(): Promise<void> {
  const provider = createProviderFromArgs(process.argv.slice(2));

  const history: ChatMessage[] = [
    { role: "system", content: "你是 LinCode 本地编程助手。" }
  ];

  const tools = [
    calculatorTool,
    createListFilesTool({ rootDir: process.cwd() }),
    createReadFileTool({ rootDir: process.cwd() })
  ];

  const rl = createInterface({ input, output });
  console.log(`已启动 LinCode 聊天原型 [当前模型: ${provider.name}]`);
  console.log("提示：输入消息开始对话，输入 /exit 或按 Ctrl+C 退出。\n");

  try {
    while (true) {
      const line = await rl.question("你> ");
      const trimmed = line.trim();

      if (trimmed === "") {
        continue;
      }
      if (trimmed === "/exit") {
        console.log("再见！");
        break;
      }

      const controller = new AbortController();
      const onSigint = (): void => {
        controller.abort();
      };
      process.once("SIGINT", onSigint);

      try {
        const res = await runAgentTurn(
          provider,
          tools,
          history,
          trimmed,
          {},
          controller.signal
        );
        console.log(`助手> ${res.reply}\n`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[错误] ${msg}\n`);
      } finally {
        process.off("SIGINT", onSigint);
      }
    }
  } finally {
    rl.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err: unknown) => {
    console.error("聊天程序异常退出:", err);
    process.exitCode = 1;
  });
}
