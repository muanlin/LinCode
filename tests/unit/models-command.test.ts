import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  AgentRunnerKey,
  CommandRegistryKey,
  DialogServiceKey,
  ModelSwitcherKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { MockModelProvider } from "../../src/model/mock-provider.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createDialogSelectorPlugin } from "../../src/plugins/dialog-selector.ts";
import { createMockModelPlugin } from "../../src/plugins/model-mock.ts";
import { createModelManagerPlugin } from "../../src/plugins/model-manager/index.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";

describe("/models 统一模型管理器弹窗交互", () => {
  it("联合 dialog-selector 与 commands 支持弹窗选择、配置 Key、思考强度与命令行切换", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "lincode-mm-dialog-"));
    const saved = {
      deepseek: process.env["DEEPSEEK_API_KEY"],
      zhipu: process.env["ZHIPU_API_KEY"],
      anthropic: process.env["ANTHROPIC_API_KEY"]
    };
    process.env["DEEPSEEK_API_KEY"] = "deepseek-key-for-offline-test";
    process.env["ZHIPU_API_KEY"] = "zhipu-key-ok";
    delete process.env["ANTHROPIC_API_KEY"];

    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        {
          plugin: createModelManagerPlugin(),
          config: {
            configPath: join(tempDir, "models.json"),
            credentialsPath: join(tempDir, "credentials.json")
          }
        }
      ]);

      const switcher = runtime.getService(ModelSwitcherKey);
      const commands = runtime.getService(CommandRegistryKey);
      const dialog = runtime.getService(DialogServiceKey);

      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };

      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      assert.equal(dialog.isModalOpen(), true);
      const items = dialog.getRenderState?.()?.items ?? [];
      assert.ok(items.some((i) => i.isHeader && i.label === "DeepSeek"));
      assert.ok(items.some((i) => i.isHeader && i.label === "智谱 GLM"));
      assert.ok(items.some((i) => i.isHeader && i.label === "Anthropic"));

      // 选择未配置密钥项 -> 自动弹出 API Key 输入弹窗，填入后直接切换成功
      const unconfiguredIdx = items.findIndex((i) => i.id === "anthropic/claude-sonnet-5-5");
      assert.ok(unconfiguredIdx >= 0);
      dialog.handleSelectItem?.(unconfiguredIdx, items[unconfiguredIdx]!);
      assert.equal(dialog.isModalOpen(), true);
      assert.match(dialog.getRenderState?.()?.subtitle ?? "", /ANTHROPIC_API_KEY/);
      assert.equal(dialog.getRenderState?.()?.maskInput, true);
      for (const ch of "sk-ant-test-key-1234") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { name: "return" });
      assert.equal(dialog.isModalOpen(), false);
      assert.equal(switcher.getCurrentModel().name, "Anthropic:claude-sonnet-5-5");

      // 重新打开 /models，选择已配置且支持思考的 GLM -> 进入思考强度弹窗
      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      const refreshedItems = dialog.getRenderState?.()?.items ?? [];
      const glmIdx = refreshedItems.findIndex((i) => i.id === "glm/glm-5.4");
      assert.ok(glmIdx >= 0);
      dialog.handleSelectItem?.(glmIdx, refreshedItems[glmIdx]!);
      assert.equal(dialog.isModalOpen(), true);
      const thinkingItems = dialog.getRenderState?.()?.items ?? [];
      const enabledIdx = thinkingItems.findIndex((i) => i.id === "enabled");
      assert.ok(enabledIdx >= 0);
      dialog.handleSelectItem?.(enabledIdx, thinkingItems[enabledIdx]!);
      assert.equal(dialog.isModalOpen(), false);
      assert.equal(switcher.getCurrentModel().name, "智谱 GLM:glm-5.4");
      assert.equal(switcher.getCurrentModel().thinkingLevel, "enabled");

      // 搜索过滤 + Ctrl+K 更换 GLM-5.4 的 API Key
      assert.equal(await commands.execute("/models", process.cwd(), io), true);
      for (const ch of "glm-5.4") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { ctrl: true, name: "k" });
      assert.equal(dialog.isModalOpen(), true);
      assert.equal(dialog.getRenderState?.()?.isInputMode, true);
      for (const ch of "new-zhipu-key-9999") {
        dialog.handleKey?.(ch, { name: ch });
      }
      dialog.handleKey?.("", { name: "return" });
      assert.equal(switcher.getMaskedApiKey?.("ZHIPU_API_KEY"), "new...9999");
      dialog.closeModal();

      assert.equal(await commands.execute("/model deepseek-flash", process.cwd(), io), true);
      const deepSeekItems = dialog.getRenderState?.()?.items ?? [];
      const maxIndex = deepSeekItems.findIndex((item) => item.id === "max");
      assert.ok(maxIndex >= 0);
      dialog.handleSelectItem?.(maxIndex, deepSeekItems[maxIndex]!);
      assert.equal(switcher.getCurrentModel().name, "DeepSeek:deepseek-flash");
      assert.equal(switcher.getCurrentModel().thinkingLevel, "max");
      assert.equal(await commands.execute("/thinking low", process.cwd(), io), true);
      assert.equal(switcher.getCurrentModel().thinkingLevel, "low");

      // 命令行直达切换
      logs.length = 0;
      assert.equal(await commands.execute("/models use deepseek/deepseek-v4-pro", process.cwd(), io), true);
      assert.equal(switcher.getCurrentModel().name, "DeepSeek:deepseek-v4-pro");
      assert.ok(logs.some((line) => line.includes("已切换模型")));
    } finally {
      await runtime.shutdown();
      if (saved.deepseek === undefined) delete process.env["DEEPSEEK_API_KEY"];
      else process.env["DEEPSEEK_API_KEY"] = saved.deepseek;
      if (saved.zhipu === undefined) delete process.env["ZHIPU_API_KEY"];
      else process.env["ZHIPU_API_KEY"] = saved.zhipu;
      if (saved.anthropic === undefined) delete process.env["ANTHROPIC_API_KEY"];
      else process.env["ANTHROPIC_API_KEY"] = saved.anthropic;
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("agent-loop 监听 model:switched 事件后立即使用新模型执行推理", async () => {
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    let emitEvent: ((event: string, payload: unknown) => Promise<void>) | undefined;
    try {
      await runtime.startAll([
        { plugin: createMockModelPlugin(), config: { replies: ["旧模型回答"] } },
        { plugin: createReadOnlyPolicyPlugin() },
        { plugin: createToolsPlugin() },
        { plugin: createMemorySessionPlugin(), config: { systemPrompt: "" } },
        { plugin: createBasicContextPlugin() },
        { plugin: createAgentLoopPlugin() },
        {
          plugin: {
            id: "test-model-emitter",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            activate(ctx) {
              emitEvent = (event, payload) => ctx.emit(event, payload);
            }
          }
        }
      ]);

      const runner = runtime.getService(AgentRunnerKey);
      const first = await runner.runTurn("第一句");
      assert.equal(first.reply, "旧模型回答");

      const nextProvider = new MockModelProvider(["新模型回答"]);
      await emitEvent!("model:switched", { provider: nextProvider, name: nextProvider.name });

      const second = await runner.runTurn("第二句");
      assert.equal(second.reply, "新模型回答");
    } finally {
      await runtime.shutdown();
    }
  });

  it("/thinking 支持中文与英文思考档位参数，且自动推导推理模型档位", async () => {
    const prevKey = process.env["DEEPSEEK_API_KEY"];
    process.env["DEEPSEEK_API_KEY"] = "sk-deepseek-test-123456";
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    try {
      await runtime.startAll([
        { plugin: createCommandsPlugin() },
        { plugin: createDialogSelectorPlugin() },
        { plugin: createModelManagerPlugin(), config: { providerId: "deepseek", modelId: "deepseek-flash" } }
      ]);

      const commands = runtime.getService(CommandRegistryKey);
      const switcher = runtime.getService(ModelSwitcherKey);
      const logs: string[] = [];
      const io: SlashCommandIo = {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      };

      await commands.execute("/thinking 高", process.cwd(), io);
      assert.equal(switcher.getCurrentModel().thinkingLevel, "high");

      await commands.execute("/thinking 最高", process.cwd(), io);
      assert.equal(switcher.getCurrentModel().thinkingLevel, "max");

      await commands.execute("/thinking 默认", process.cwd(), io);
      assert.equal(switcher.getCurrentModel().thinkingLevel, undefined);
      assert.ok(logs.some((line) => line.includes("高")));
    } finally {
      await runtime.shutdown();
      if (prevKey === undefined) {
        delete process.env["DEEPSEEK_API_KEY"];
      } else {
        process.env["DEEPSEEK_API_KEY"] = prevKey;
      }
    }
  });
});
