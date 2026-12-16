import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadClientPrefs,
  resolveClientPrefsPath,
  resolveClientScope,
  resolveDesktopSessionsDir,
  saveClientPrefsPatch
} from "../../src/config/client-prefs.ts";
import { ModelStore } from "../../src/model/model-store.ts";

test("resolveClientScope 区分 CLI 与 Desktop 宿主", () => {
  assert.equal(resolveClientScope({}), "cli");
  assert.equal(resolveClientScope({ LINCODE_DESKTOP_HOST: "1" }), "desktop");
  assert.equal(resolveClientScope({ LINCODE_CLIENT_SCOPE: "desktop" }), "desktop");
  assert.equal(resolveClientScope({ LINCODE_CLIENT_SCOPE: "cli", LINCODE_DESKTOP_HOST: "1" }), "cli");
});

test("resolveClientPrefsPath 与 resolveDesktopSessionsDir 在非测试环境下指向用户目录 ~/.lincode", () => {
  const cliPath = resolveClientPrefsPath({ env: {} });
  const desktopPath = resolveClientPrefsPath({ env: { LINCODE_DESKTOP_HOST: "1" } });
  assert.equal(cliPath, join(homedir(), ".lincode", "cli-prefs.json"));
  assert.equal(desktopPath, join(homedir(), ".lincode", "desktop-prefs.json"));

  assert.equal(resolveDesktopSessionsDir({}), undefined);
  assert.equal(
    resolveDesktopSessionsDir({ LINCODE_DESKTOP_HOST: "1" }),
    join(homedir(), ".lincode", "sessions")
  );
  // 测试上下文默认不落盘到宿主机用户目录
  assert.equal(resolveClientPrefsPath({ env: { NODE_TEST_CONTEXT: "child-v8" } }), undefined);
  assert.equal(
    resolveDesktopSessionsDir({ LINCODE_DESKTOP_HOST: "1", NODE_TEST_CONTEXT: "child-v8" }),
    undefined
  );
});

test("CLI 与 Desktop 共享 models.json 提供商，但默认选中模型与权限档位各自独立", () => {
  const dir = mkdtempSync(join(tmpdir(), "lincode-client-prefs-"));
  try {
    const modelsPath = join(dir, "models.json");
    const credsPath = join(dir, "credentials.json");
    const cliPrefsPath = join(dir, "cli-prefs.json");
    const desktopPrefsPath = join(dir, "desktop-prefs.json");

    // 即使 models.json 尚不存在，客户端各自选中内置模型也互不干扰
    const cliStore = new ModelStore({
      path: modelsPath,
      clientPrefsPath: cliPrefsPath,
      credentials: { path: credsPath, env: {} }
    });
    const desktopStore = new ModelStore({
      path: modelsPath,
      clientPrefsPath: desktopPrefsPath,
      credentials: { path: credsPath, env: {} }
    });

    const deepseekModelId = cliStore.getProvider("deepseek")!.models[0]!.id;
    const openaiModelId = desktopStore.getProvider("openai")!.models[0]!.id;

    cliStore.setActiveModel("deepseek", deepseekModelId, "disabled");
    desktopStore.setActiveModel("openai", openaiModelId, "high");

    // 桌面端新增自定义提供商后，CLI 重新加载可见，但各自 activeModel 保持独立
    desktopStore.upsertProvider({
      id: "my-custom",
      displayName: "My Custom",
      api: "openai-completions",
      baseUrl: "https://example.com/v1",
      models: [{ id: "custom-1" }]
    });

    const cliReloaded = new ModelStore({
      path: modelsPath,
      clientPrefsPath: cliPrefsPath,
      credentials: { path: credsPath, env: {} }
    });
    const desktopReloaded = new ModelStore({
      path: modelsPath,
      clientPrefsPath: desktopPrefsPath,
      credentials: { path: credsPath, env: {} }
    });

    assert.ok(cliReloaded.getProvider("my-custom"), "CLI 应共享读取到桌面端配置的提供商");
    assert.deepEqual(cliReloaded.getActive(), {
      providerId: "deepseek",
      modelId: deepseekModelId,
      thinkingLevel: "disabled"
    });
    assert.deepEqual(desktopReloaded.getActive(), {
      providerId: "openai",
      modelId: openaiModelId,
      thinkingLevel: "high"
    });

    // 权限与模式偏好补丁合并写入不覆盖 activeModel
    saveClientPrefsPatch({ defaultPermission: "auto-safe", defaultMode: "plan" }, { path: cliPrefsPath });
    saveClientPrefsPatch({ defaultPermission: "ask", defaultMode: "build" }, { path: desktopPrefsPath });

    const cliPrefs = loadClientPrefs({ path: cliPrefsPath });
    const desktopPrefs = loadClientPrefs({ path: desktopPrefsPath });
    assert.equal(cliPrefs.defaultPermission, "auto-safe");
    assert.equal(cliPrefs.defaultMode, "plan");
    assert.equal(cliPrefs.activeModel?.modelId, deepseekModelId);
    assert.equal(desktopPrefs.defaultPermission, "ask");
    assert.equal(desktopPrefs.defaultMode, "build");
    assert.equal(desktopPrefs.activeModel?.modelId, openaiModelId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
