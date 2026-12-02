/**
 * LinCode - P21-1 工作区级配置安全发现与合并测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveBootstrapAppConfig } from "../../src/bootstrap.ts";
import type { AppConfig } from "../../src/config/app-config.ts";
import { mergeWorkspaceAppConfig } from "../../src/config/workspace-config.ts";

function makeBaseConfig(): AppConfig {
  return {
    autoDiscover: {
      enabled: true,
      dirs: [".lincode/plugins"],
      disabled: ["skip-base"]
    },
    registry: {
      manifests: ["configs/base-manifest.json"],
      allowedPackages: ["lincode-plugin-hello"],
      maxPermissionTier: "workspace-write"
    },
    plugins: [
      { id: "model-mock", config: { replies: ["hi"] } },
      { id: "mode-manager", config: { defaultMode: "plan", defaultPermission: "ask" } },
      { id: "policy-mode", config: { requireApprovalInBuild: true } },
      { id: "tools" }
    ]
  };
}

test("P21-1 工作区本地配置安全发现与合并", async (t) => {
  await t.test("1. 从任意工作目录启动时自动发现并安全合并 .lincode/config.yaml（支持省略 plugins）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-ws-cfg-"));
    try {
      await mkdir(join(dir, ".lincode"), { recursive: true });
      await writeFile(
        join(dir, ".lincode/config.yaml"),
        [
          "autoDiscover:",
          "  disabled: [local-unused]",
          "registry:",
          "  maxPermissionTier: readonly",
          "plugins:",
          "  - id: model-mock",
          "    config:",
          "      defaultMaxTokens: 2048",
          "  - id: rag-basic",
          "    config:",
          "      defaultMode: bm25"
        ].join("\n"),
        "utf8"
      );

      const res = await resolveBootstrapAppConfig({
        configPath: resolve(process.cwd(), "configs/mock-tui.json"),
        workspaceDir: dir
      });

      assert.equal(res.workspaceConfigPath, join(dir, ".lincode/config.yaml"));
      assert.equal(res.appConfig.registry?.maxPermissionTier, "readonly");
      assert.ok(res.appConfig.autoDiscover?.disabled?.includes("local-unused"));

      const rag = res.appConfig.plugins.find((p) => p.id === "rag-basic");
      assert.ok(rag);
      assert.equal((rag.config as Record<string, unknown>)["defaultMode"], "bm25");

      // disableLocalConfig (--no-local-config) 应跳过项目配置
      const disabledRes = await resolveBootstrapAppConfig({
        configPath: resolve(process.cwd(), "configs/mock-tui.json"),
        workspaceDir: dir,
        disableLocalConfig: true
      });
      assert.equal(disabledRes.workspaceConfigPath, undefined);
      assert.equal(disabledRes.appConfig.registry?.maxPermissionTier, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("2. 严格禁止放宽 mode-manager、maxPermissionTier、allowedPackages 或禁用安全插件", () => {
    const base = makeBaseConfig();

    // 放宽 defaultMode: plan -> build 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "mode-manager", config: { defaultMode: "build" } }]
        }),
      /安全策略拒绝.*defaultMode/
    );

    // 放宽 defaultPermission: ask -> allow-all 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "mode-manager", config: { defaultPermission: "allow-all" } }]
        }),
      /安全策略拒绝.*defaultPermission/
    );

    // 放宽 maxPermissionTier: workspace-write -> full 必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [],
          registry: { maxPermissionTier: "full" }
        }),
      /安全策略拒绝.*maxPermissionTier/
    );

    // 追加允许名单外的 npm 包必须拒绝
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [],
          registry: { allowedPackages: ["evil-pkg"] }
        }),
      /安全策略拒绝.*allowedPackages/
    );

    // 禁止禁用或修改策略/审批/沙箱/钩子/Shell/删除插件
    for (const lockedId of ["policy-mode", "approval-tui", "sandbox-local", "hooks", "tool-shell"]) {
      assert.throws(
        () =>
          mergeWorkspaceAppConfig(base, {
            plugins: [{ id: lockedId, enabled: false }]
          }),
        /安全策略拒绝.*受保护插件/
      );
    }

    // 禁止修改插件 rootDir 逃逸工作区
    assert.throws(
      () =>
        mergeWorkspaceAppConfig(base, {
          plugins: [{ id: "agent-loop", config: { rootDir: "/etc" } }]
        }),
      /安全策略拒绝.*rootDir/
    );

    // 允许进一步收紧策略：ask -> deny-all
    const tightened = mergeWorkspaceAppConfig(base, {
      plugins: [{ id: "mode-manager", config: { defaultPermission: "deny-all" } }],
      registry: { maxPermissionTier: "readonly" }
    });
    const mm = tightened.plugins.find((p) => p.id === "mode-manager");
    assert.equal((mm?.config as Record<string, unknown>)["defaultPermission"], "deny-all");
    assert.equal(tightened.registry?.maxPermissionTier, "readonly");
  });
});
