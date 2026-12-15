/**
 * LinCode - 统一模型管理器测试（单一 models.json、凭证优先级、动态代理、探测与 CLI）
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  CommandRegistryKey,
  ModelProviderKey,
  ModelSwitcherKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { BUILTIN_PROVIDERS, getBuiltinProvider, resolveThinkingLevels } from "../../src/model/builtin-providers.ts";
import { ModelStore, resolveModelsConfigPath } from "../../src/model/model-store.ts";
import { createModelManagerPlugin } from "../../src/plugins/model-manager/index.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  clearMemoryCredentials,
  deleteUserCredential,
  getMaskedUserCredential,
  getUserCredentialSource,
  hasStoredUserCredential,
  resolveUserCredential,
  saveUserCredential
} from "../../src/model/user-credentials.ts";

const ENV_KEYS = [
  "DEEPSEEK_API_KEY",
  "DASHSCOPE_API_KEY",
  "ZHIPU_API_KEY",
  "GLM_API_KEY",
  "XFYUN_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY"
] as const;

function silentRuntime(): PluginRuntime {
  return new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
}

function withEnv<T>(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const restore = (): void => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore);
    }
    restore();
    return Promise.resolve(result);
  } catch (err) {
    restore();
    throw err;
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "lincode-mm-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withModelsServer(
  payload: unknown,
  fn: (url: string, requests: Array<{ url: string; authorization?: string }>) => Promise<void>
): Promise<void> {
  const requests: Array<{ url: string; authorization?: string }> = [];
  const server: Server = createServer((req, res) => {
    requests.push({
      url: req.url ?? "",
      ...(typeof req.headers.authorization === "string"
        ? { authorization: req.headers.authorization }
        : {})
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function createIo(): { io: SlashCommandIo; logs: string[] } {
  const logs: string[] = [];
  return {
    logs,
    io: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => logs.push(message),
      raw: (message) => logs.push(message)
    }
  };
}

describe("统一模型提供商目录与配置路径", () => {
  it("内置 6 个平等提供商，思考档位按 thinkingStyle 推导", () => {
    assert.deepEqual(
      BUILTIN_PROVIDERS.map((provider) => provider.id),
      ["deepseek", "bailian", "xfyun", "glm", "anthropic", "openai"]
    );
    const deepseek = getBuiltinProvider("deepseek");
    assert.ok(deepseek);
    assert.equal(deepseek.api, "openai-completions");
    assert.ok(deepseek.models.some((model) => model.id === "deepseek-flash"));
    assert.equal(deepseek.models.find((model) => model.id === "deepseek-flash")?.contextWindow, 1_000_000);

    const levels = resolveThinkingLevels(deepseek);
    assert.ok(levels.includes("low"));
    assert.ok(levels.includes("medium"));
    assert.ok(levels.includes("high"));
    assert.ok(levels.includes("max"));

    const bailian = getBuiltinProvider("bailian");
    assert.ok(bailian);
    assert.ok(resolveThinkingLevels(bailian).includes("max"));

    const glm = getBuiltinProvider("glm");
    assert.ok(glm);
    assert.deepEqual(resolveThinkingLevels(glm), ["enabled", "disabled"]);
    assert.deepEqual(resolveThinkingLevels({ thinkingStyle: "none" }), []);
  });

  it("models.json 路径支持 LINCODE_MODELS_CONFIG_PATH 覆盖，测试环境默认内存态", () => {
    assert.equal(resolveModelsConfigPath({ NODE_TEST_CONTEXT: "child-v8" }), undefined);
    assert.equal(
      resolveModelsConfigPath({ NODE_TEST_CONTEXT: "child-v8", LINCODE_MODELS_CONFIG_PATH: "D:/tmp/models.json" }),
      "D:/tmp/models.json"
    );
    assert.match(resolveModelsConfigPath({}) ?? "", /models\.json$/);
  });
});

describe("统一用户凭证读写", () => {
  it("已保存凭证优先于环境变量，删除后自动回退环境变量", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "credentials.json");
      saveUserCredential("DEEPSEEK_API_KEY", "sk-stored-123456", { path });
      assert.equal(hasStoredUserCredential("DEEPSEEK_API_KEY", { path }), true);
      assert.equal(
        resolveUserCredential("DEEPSEEK_API_KEY", { DEEPSEEK_API_KEY: "env-key" }, { path }),
        "sk-stored-123456"
      );
      assert.equal(getUserCredentialSource("DEEPSEEK_API_KEY", { DEEPSEEK_API_KEY: "env-key" }, { path }), "stored");
      assert.equal(getMaskedUserCredential("DEEPSEEK_API_KEY", {}, { path }), "sk-...3456");

      const file = await readFile(path, "utf8");
      assert.match(file, /sk-stored-123456/);

      assert.equal(deleteUserCredential("DEEPSEEK_API_KEY", { path }), true);
      assert.equal(
        resolveUserCredential("DEEPSEEK_API_KEY", { DEEPSEEK_API_KEY: "env-key" }, { path }),
        "env-key"
      );
      assert.equal(getUserCredentialSource("DEEPSEEK_API_KEY", { DEEPSEEK_API_KEY: "env-key" }, { path }), "env");
      assert.equal(resolveUserCredential("DEEPSEEK_API_KEY", {}, { path }), undefined);
    });
  });

  it("测试内存态支持保存/读取/删除且不落盘", () => {
    clearMemoryCredentials();
    saveUserCredential("MY_KEY", "memory-secret", { path: false });
    assert.equal(resolveUserCredential("MY_KEY", {}, { path: false }), "memory-secret");
    assert.equal(deleteUserCredential("MY_KEY", { path: false }), true);
    assert.equal(resolveUserCredential("MY_KEY", {}, { path: false }), undefined);
    clearMemoryCredentials();
  });
});

describe("ModelStore 单一配置合并与持久化", () => {
  it("合并内置与 models.json、字段级覆盖、原子写入并支持重新加载", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      const credentialsPath = join(dir, "credentials.json");
      await writeFile(
        modelsPath,
        JSON.stringify(
          {
            version: 1,
            active: { providerId: "deepseek", modelId: "deepseek-v4-pro", thinkingLevel: "high" },
            providers: {
              deepseek: { baseUrl: "https://proxy.example.com/v1" },
              "my-gateway": {
                displayName: "自建中转站",
                api: "openai-completions",
                baseUrl: "https://gateway.example.com/v1",
                models: [{ id: "qwen3-coder-plus", contextWindow: 262_144, maxOutputTokens: 65_536 }]
              }
            }
          },
          null,
          2
        ),
        "utf8"
      );
      const store = new ModelStore({ path: modelsPath, credentials: { path: credentialsPath } });
      const providers = store.listProviders();
      assert.equal(providers.length, 7);
      const deepseek = store.getProvider("deepseek");
      assert.equal(deepseek?.baseUrl, "https://proxy.example.com/v1");
      // 覆盖 baseUrl 时未提供 models，应沿用内置模型目录
      assert.ok((deepseek?.models.length ?? 0) >= 2);
      const gateway = store.getProvider("my-gateway");
      assert.equal(gateway?.apiKeyEnv, "LINCODE_PROVIDER_MY_GATEWAY_KEY");
      assert.equal(gateway?.builtin, false);

      assert.deepEqual(store.getActive(), {
        providerId: "deepseek",
        modelId: "deepseek-v4-pro",
        thinkingLevel: "high"
      });

      store.upsertProvider(
        {
          ...gateway!,
          models: [
            ...gateway!.models,
            { id: "glm-4.6", contextWindow: 200_000 }
          ]
        },
        "sk-gateway-secret"
      );
      const modelsFile = await readFile(modelsPath, "utf8");
      assert.equal(modelsFile.includes("sk-gateway-secret"), false);
      assert.match(await readFile(credentialsPath, "utf8"), /sk-gateway-secret/);

      store.setActiveModel("my-gateway", "qwen3-coder-plus", "max");
      const reloaded = new ModelStore({ path: modelsPath, credentials: { path: credentialsPath } });
      assert.equal(reloaded.getActive()?.providerId, "my-gateway");
      assert.equal(reloaded.getProvider("my-gateway")?.models.length, 2);
      assert.equal(reloaded.getProvider("deepseek")?.baseUrl, "https://proxy.example.com/v1");
    });
  });

  it("损坏的 models.json 安全降级并告警", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      await writeFile(modelsPath, "{ not valid json", "utf8");
      const warnings: string[] = [];
      const store = new ModelStore({ path: modelsPath, warn: (message) => warnings.push(message) });
      assert.ok(warnings.some((message) => message.includes("降级")));
      assert.equal(store.listProviders().length, 6);
    });
  });

  it("采纳模型列表时保留已有调优参数，禁止把已有列表清空为 0", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      const credentialsPath = join(dir, "credentials.json");
      const store = new ModelStore({ path: modelsPath, credentials: { path: credentialsPath } });
      store.upsertProvider({
        id: "gateway",
        displayName: "Gateway",
        api: "openai-completions",
        baseUrl: "https://gateway.example.com/v1",
        models: [
          { id: "m1", displayName: "Tuned M1", contextWindow: 4096, maxOutputTokens: 1024 }
        ]
      });
      const adopted = store.adoptProviderModels("gateway", [
        { id: "m1", displayName: "Server M1", contextWindow: 9999, maxOutputTokens: 9999 },
        { id: "m2", displayName: "Server M2", contextWindow: 8192 }
      ]);
      assert.equal(adopted.models.length, 2);
      const m1 = adopted.models.find((model) => model.id === "m1");
      assert.equal(m1?.displayName, "Tuned M1");
      assert.equal(m1?.contextWindow, 4096);
      assert.equal(m1?.maxOutputTokens, 1024);
      assert.equal(adopted.models.find((model) => model.id === "m2")?.contextWindow, 8192);
      assert.throws(() => store.adoptProviderModels("gateway", []), /不能清空为 0/);
    });
  });

  it("删除自定义提供商与重置内置提供商覆盖", async () => {
    await withTempDir(async (dir) => {
      const store = new ModelStore({
        path: join(dir, "models.json"),
        credentials: { path: join(dir, "credentials.json") }
      });
      const builtin = getBuiltinProvider("deepseek");
      assert.ok(builtin);
      store.upsertProvider({ ...builtin, baseUrl: "https://custom.example.com" });
      assert.equal(store.getProvider("deepseek")?.baseUrl, "https://custom.example.com");
      assert.equal(store.deleteProvider("deepseek"), true);
      assert.equal(store.getProvider("deepseek")?.baseUrl, builtin.baseUrl);
      assert.equal(store.deleteProvider("deepseek"), false);

      store.upsertProvider({
        id: "custom",
        displayName: "Custom",
        api: "openai-completions",
        baseUrl: "https://custom.example.com",
        models: [{ id: "m1" }]
      });
      store.setActiveModel("custom", "m1", null);
      assert.equal(store.deleteProvider("custom"), true);
      assert.equal(store.getProvider("custom"), undefined);
      assert.equal(store.getActive(), undefined);
    });
  });
});

describe("统一 model-manager 插件服务", () => {
  it("统一凭证优先级、热切换动态代理与提供商管理", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      const credentialsPath = join(dir, "credentials.json");
      await saveUserCredential("DEEPSEEK_API_KEY", "sk-stored-ds-key", { path: credentialsPath });
      await withEnv({ DEEPSEEK_API_KEY: "env-ds-key", ZHIPU_API_KEY: "env-glm-key" }, async () => {
        const runtime = silentRuntime();
        try {
          await runtime.startAll([
            { plugin: createModelManagerPlugin(), config: { configPath: modelsPath, credentialsPath } }
          ]);
          const service = runtime.getService(ModelSwitcherKey);
          const provider = runtime.getService(ModelProviderKey);
          assert.equal(service.getProvider("deepseek")?.apiKeyEnv, "DEEPSEEK_API_KEY");
          const deepseekSummary = service.listProviders().find((item) => item.id === "deepseek");
          assert.equal(deepseekSummary?.hasApiKey, true);
          assert.equal(deepseekSummary?.apiKeySource, "stored");
          assert.equal(JSON.stringify(service.listProviders()).includes("sk-stored-ds-key"), false);

          // 无持久化 active 时回退到第一个就绪提供商
          assert.equal(provider.name, "DeepSeek:deepseek-flash");
          const stableProxy = service.getCurrentModel();
          assert.equal(stableProxy, provider);

          const switched = service.switchModel("deepseek-v4-pro");
          assert.equal(switched.provider.name, "DeepSeek:deepseek-v4-pro");
          // 旧引用（稳定代理）应立即指向新模型，无需监听 model:switched
          assert.equal(stableProxy.name, "DeepSeek:deepseek-v4-pro");
          assert.equal(stableProxy.thinkingLevel, undefined);

          const thinking = service.setThinkingLevel!("low");
          assert.equal(thinking.provider.thinkingLevel, "low");

          assert.throws(() => service.switchModel("glm/glm-5.4", "high"), /不支持思考强度/);
          const glm = service.switchModel("glm/glm-5.4", "enabled");
          assert.equal(glm.provider.name, "智谱 GLM:glm-5.4");
          assert.equal(glm.provider.thinkingLevel, "enabled");

          // 自定义提供商 + 凭证明文不入 models.json
          const custom = service.upsertProvider(
            {
              id: "my-gateway",
              displayName: "自建中转站",
              api: "openai-completions",
              baseUrl: "https://gateway.example.com/v1",
              models: [{ id: "qwen3-coder-plus", contextWindow: 262_144 }]
            },
            "sk-custom-key-9876"
          );
          assert.equal(custom.hasApiKey, true);
          assert.equal(custom.apiKeySource, "stored");
          assert.equal(custom.maskedApiKey, "sk-...9876");
          const modelsRaw = await readFile(modelsPath, "utf8");
          assert.equal(modelsRaw.includes("sk-custom-key-9876"), false);

          const gatewaySwitch = service.switchModel("my-gateway/qwen3-coder-plus");
          assert.equal(gatewaySwitch.provider.name, "自建中转站:qwen3-coder-plus");

          // 采纳探测结果保留调优参数
          const adopted = service.adoptProviderModels("my-gateway", [
            { id: "qwen3-coder-plus", displayName: "Qwen3 Coder Plus", contextWindow: 999_999 },
            { id: "glm-4.6", displayName: "GLM 4.6" }
          ]);
          assert.equal(adopted.models.length, 2);
          assert.equal(
            adopted.models.find((model) => model.id === "qwen3-coder-plus")?.contextWindow,
            262_144
          );
          assert.equal(
            adopted.models.find((model) => model.id === "glm-4.6")?.displayName,
            "GLM 4.6"
          );

          // 删除激活中的自定义提供商后回退到就绪提供商
          assert.equal(service.deleteProvider("my-gateway"), true);
          assert.equal(service.getProvider("my-gateway"), undefined);
          assert.equal(service.getCurrentModel().name, "DeepSeek:deepseek-flash");

          // 内置覆盖可通过 resetProvider 恢复默认
          const deepseek = service.getProvider("deepseek");
          assert.ok(deepseek);
          service.upsertProvider({ ...deepseek, baseUrl: "https://override.example.com" });
          assert.equal(service.getProvider("deepseek")?.baseUrl, "https://override.example.com");
          const reset = service.resetProvider("deepseek");
          assert.equal(reset?.baseUrl, "https://api.deepseek.com");

          // 清除已存凭证后回退环境变量
          service.upsertProvider({ ...service.getProvider("deepseek")! }, null);
          assert.equal(service.listProviders().find((item) => item.id === "deepseek")?.apiKeySource, "env");
        } finally {
          await runtime.shutdown();
        }
      });
    });
  });

  it("没有可用凭证时启动不崩溃，调用模型给出清晰引导", async () => {
    await withTempDir(async (dir) => {
      await withEnv({}, async () => {
        const runtime = silentRuntime();
        try {
          await runtime.startAll([
            {
              plugin: createModelManagerPlugin(),
              config: {
                configPath: join(dir, "models.json"),
                credentialsPath: join(dir, "credentials.json")
              }
            }
          ]);
          const provider = runtime.getService(ModelProviderKey);
          assert.equal(provider.name, "未配置模型");
          await assert.rejects(
            () => provider.complete({ messages: [{ role: "user", content: "hi" }] }),
            /尚未配置模型|API Key/
          );
        } finally {
          await runtime.shutdown();
        }
      });
    });
  });

  it("通过 model-manager 插件探测已保存提供商的实时模型（本地 HTTP 桩）", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      const credentialsPath = join(dir, "credentials.json");
      await withModelsServer({ data: [{ id: "m-live", display_name: "Live Model", context_length: 4096 }] }, async (url, requests) => {
        const runtime = silentRuntime();
        try {
          await runtime.startAll([
            {
              plugin: createModelManagerPlugin(),
              config: { configPath: modelsPath, credentialsPath }
            }
          ]);
          const service = runtime.getService(ModelSwitcherKey);
          service.upsertProvider(
            {
              id: "local-gateway",
              displayName: "Local",
              api: "openai-completions",
              baseUrl: url,
              models: []
            },
            "local-key-123"
          );
          const discovered = await service.discoverModels({ providerId: "local-gateway" });
          assert.equal(discovered.length, 1);
          assert.equal(discovered[0]?.id, "m-live");
          assert.equal(discovered[0]?.contextWindow, 4096);
          assert.equal(requests.at(-1)?.url, "/models");
          assert.equal(requests.at(-1)?.authorization, "Bearer local-key-123");
        } finally {
          await runtime.shutdown();
        }
      });
    });
  });

  it("CLI /models 子命令覆盖 providers/add/discover/use/remove/thinking", async () => {
    await withTempDir(async (dir) => {
      const modelsPath = join(dir, "models.json");
      const credentialsPath = join(dir, "credentials.json");
      await withEnv({ DEEPSEEK_API_KEY: "env-ds-key" }, async () => {
        await withModelsServer(
          {
            data: [
              { id: "m1", display_name: "Model One", context_length: 4096 },
              { id: "m2", display_name: "Model Two" }
            ]
          },
          async (url) => {
            const runtime = silentRuntime();
            try {
              await runtime.startAll([
                { plugin: createCommandsPlugin() },
                {
                  plugin: createModelManagerPlugin(),
                  config: { configPath: modelsPath, credentialsPath }
                }
              ]);
              const commands = runtime.getService(CommandRegistryKey);
              const service = runtime.getService(ModelSwitcherKey);
              const { io, logs } = createIo();

              assert.equal(await commands.execute("/models providers", process.cwd(), io), true);
              assert.ok(logs.some((line) => line.includes("[deepseek]")));
              assert.ok(logs.some((line) => line.includes("[xfyun]")));

              logs.length = 0;
              assert.equal(
                await commands.execute(
                  `/models add custom ${url} openai-completions sk-custom-key`,
                  process.cwd(),
                  io
                ),
                true
              );
              assert.ok(logs.some((line) => line.includes("已保存提供商 'custom'")));

              logs.length = 0;
              assert.equal(await commands.execute("/models discover custom", process.cwd(), io), true);
              assert.ok(logs.some((line) => line.includes("m1")));
              assert.ok(logs.some((line) => line.includes("m2")));

              // use 可自动采纳 discover 返回的模型并切换
              logs.length = 0;
              assert.equal(await commands.execute("/models use custom/m2", process.cwd(), io), true);
              assert.equal(service.getCurrentModel().name, "custom:m2");
              assert.ok(logs.some((line) => line.includes("已采纳并切换模型")));

              logs.length = 0;
              assert.equal(await commands.execute("/models remove custom", process.cwd(), io), true);
              assert.ok(logs.some((line) => line.includes("已删除或重置提供商")));
              assert.equal(service.getProvider("custom"), undefined);
              assert.equal(service.getCurrentModel().name, "DeepSeek:deepseek-flash");

              assert.equal(await commands.execute("/thinking low", process.cwd(), io), true);
              assert.equal(service.getCurrentModel().thinkingLevel, "low");

              assert.equal(await commands.execute("/models deepseek-v4-pro", process.cwd(), io), true);
              assert.equal(service.getCurrentModel().name, "DeepSeek:deepseek-v4-pro");
            } finally {
              await runtime.shutdown();
            }
          }
        );
      });
    });
  });
});
