/**
 * 系统维护、原厂插件保障、独立修复、备份恢复与产品隔离专项测试
 *
 * 全部破坏性操作严格在 os.tmpdir() 隔离临时目录中执行，不操作真实用户目录或仓库文件。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  cleanCategories,
  createBackup,
  createMaintenanceProductProfile,
  diagnoseSystem,
  executeFactoryReset,
  inspectFactoryPlugins,
  inspectStorageInventory,
  listBackups,
  previewFactoryReset,
  previewRestore,
  repairSystem,
  restoreBackup,
  restoreFactoryPlugins,
  runMaintenanceCli,
  withMaintenanceLock,
  type MaintenanceProductProfile
} from "../../src/maintenance/index.ts";
import { runBootstrap, startFromAppConfig } from "../../src/bootstrap.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createMemorySessionPlugin } from "../../src/plugins/session-memory.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createBasicContextPlugin } from "../../src/plugins/context-basic.ts";
import { createAgentLoopPlugin } from "../../src/plugins/agent-loop.ts";
import { createWebUiPlugin } from "../../src/plugins/web-ui.ts";
import { ModelProviderKey, WebServerServiceKey } from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";

async function withIsolatedEnv(
  fn: (ctx: { root: string; workspaceDir: string; homeDir: string; profile: MaintenanceProductProfile }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lincode-maint-"));
  const workspaceDir = join(root, "ws");
  const homeDir = join(root, "home");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  const profile = createMaintenanceProductProfile({
    productId: "lincode",
    productName: "LinCode",
    productVersion: "1.7.3",
    workspaceDir,
    homeDir,
    workspaceStateDir: ".lincode",
    applicationRootDir: process.cwd()
  });
  try {
    await fn({ root, workspaceDir, homeDir, profile });
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

test("maintenance: 原厂插件恢复支持单个恢复与全部恢复，且保留无关第三方插件", async () => {
  await withIsolatedEnv(async ({ workspaceDir, profile }) => {
    const stateDir = join(workspaceDir, ".lincode");
    const pluginsDir = join(stateDir, "plugins");
    await mkdir(pluginsDir, { recursive: true });

    // 禁用两个原厂插件 + 用本地文件覆盖一个原厂插件 + 添加一个第三方插件
    await writeFile(
      join(stateDir, "plugins-state.json"),
      JSON.stringify({ version: 1, disabled: ["task-clarifier", "agent-teams", "third-party-a"] }),
      "utf8"
    );
    await writeFile(
      join(pluginsDir, "override-clarifier.ts"),
      `export const plugin = { id: "task-clarifier", version: "0.1.0", activate() {} };\n`,
      "utf8"
    );
    await writeFile(
      join(pluginsDir, "third-party-a.ts"),
      `export const plugin = { id: "third-party-a", version: "1.0.0", activate() {} };\n`,
      "utf8"
    );

    const before = await inspectFactoryPlugins(profile);
    assert.equal(before.find((p) => p.pluginId === "task-clarifier")?.status, "shadowed");
    assert.equal(before.find((p) => p.pluginId === "agent-teams")?.status, "disabled");

    // 单独恢复 task-clarifier，不影响 agent-teams 与 third-party-a
    const single = await restoreFactoryPlugins(profile, { pluginId: "task-clarifier" });
    assert.equal(single.ok, true);
    assert.deepEqual(single.restoredPlugins, ["task-clarifier"]);
    assert.equal(single.quarantinedFiles.length, 1);
    assert.equal(existsSync(join(pluginsDir, "third-party-a.ts")), true);

    const mid = await inspectFactoryPlugins(profile);
    assert.equal(mid.find((p) => p.pluginId === "task-clarifier")?.status, "factory");
    assert.equal(mid.find((p) => p.pluginId === "agent-teams")?.status, "disabled");

    // 统一恢复全部原厂插件，仍保留 third-party-a 的文件与开关状态
    const allRes = await restoreFactoryPlugins(profile, { all: true });
    assert.equal(allRes.ok, true);
    assert.ok(allRes.restoredPlugins.includes("agent-teams"));
    assert.equal(existsSync(join(pluginsDir, "third-party-a.ts")), true);
    const savedState = JSON.parse(await readFile(join(stateDir, "plugins-state.json"), "utf8")) as { disabled: string[] };
    assert.deepEqual(savedState.disabled, ["third-party-a"]);
  });
});

test("maintenance: 配置损坏、本地插件损坏与会话尾部半行导致启动异常时，独立 repair 可恢复正常启动", async () => {
  await withIsolatedEnv(async ({ workspaceDir, homeDir, profile }) => {
    const stateDir = join(workspaceDir, ".lincode");
    await mkdir(join(stateDir, "plugins"), { recursive: true });
    await mkdir(profile.sessionsDir, { recursive: true });

    // 1. 写入损坏的工作区配置、损坏的 plugins-state.json、损坏的 models.json
    await writeFile(join(stateDir, "config.json"), "{ invalid json", "utf8");
    await writeFile(join(stateDir, "plugins-state.json"), "not-json", "utf8");
    await writeFile(join(homeDir, "models.json"), "[not-an-object]", "utf8");
    // 2. 写入缺少导出的损坏本地插件
    await writeFile(join(stateDir, "plugins", "broken-plugin.ts"), "const x = 1; // no export", "utf8");
    // 3. 写入含末尾半行的会话文件
    const goodLine = JSON.stringify({
      formatVersion: 1,
      sessionId: "s1",
      seq: 1,
      timestamp: new Date().toISOString(),
      type: "message",
      message: { role: "user", content: "hello" }
    });
    await writeFile(join(profile.sessionsDir, "s1.jsonl"), `${goodLine}\n{"formatVersion":1,"truncated`, "utf8");

    const diagBefore = await diagnoseSystem(profile);
    assert.equal(diagBefore.canBootNormally, false);
    assert.ok(diagBefore.plan.length >= 5);

    const repairRes = await repairSystem(profile, { createBackupFirst: true });
    assert.equal(repairRes.ok, true);
    assert.ok(repairRes.backupPath && existsSync(repairRes.backupPath));
    assert.equal(repairRes.after.canBootNormally, true);

    // 验证会话有效行完整保留且半行已裁剪
    const repairedSession = (await readFile(join(profile.sessionsDir, "s1.jsonl"), "utf8")).trim().split("\n");
    assert.equal(repairedSession.length, 1);
    assert.equal(repairedSession[0], goodLine);

    // 验证修复后核心运行时可正常启动
    const rt = await startFromAppConfig(
      { plugins: [{ id: "model-mock" }, { id: "session-memory" }, { id: "policy-readonly" }, { id: "tools" }, { id: "context-basic" }, { id: "agent-loop" }] },
      { rootDir: workspaceDir, includeCli: false, silentLogger: true }
    );
    await rt.shutdown();
  });
});

test("maintenance: 数据分类、普通备份排除凭据、加密凭据备份、选择性恢复、冲突重命名与中断原子回滚", async () => {
  await withIsolatedEnv(async ({ workspaceDir, homeDir, profile }) => {
    // 模拟工作区工程源码（绝不可纳入应用备份或被清理/重置）
    await mkdir(join(workspaceDir, "src"), { recursive: true });
    await writeFile(join(workspaceDir, "src", "project-code.ts"), "export const keepMe = true;\n", "utf8");

    // 写入各类应用自有数据
    await writeFile(join(homeDir, "models.json"), JSON.stringify({ version: 1, providers: { custom: {} } }), "utf8");
    await writeFile(join(homeDir, "credentials.json"), JSON.stringify({ DEEPSEEK_API_KEY: "sk-secret-123" }), "utf8");
    await mkdir(profile.sessionsDir, { recursive: true });
    await writeFile(join(profile.sessionsDir, "chat-1.jsonl"), "session-v1\n", "utf8");
    await mkdir(join(workspaceDir, ".lincode", "jobs"), { recursive: true });
    await writeFile(join(workspaceDir, ".lincode", "jobs", "job1.log"), "cached log", "utf8");

    const inv = await inspectStorageInventory(profile);
    assert.equal(inv.hasCredentials, true);
    assert.ok(inv.categories.find((c) => c.id === "config")!.fileCount >= 1);
    assert.ok(inv.categories.find((c) => c.id === "sessions")!.fileCount >= 1);
    assert.ok(inv.categories.find((c) => c.id === "cache")!.fileCount >= 1);

    // 1. 普通备份：绝不包含 credentials.json，且不包含工作区工程源码
    const plainBk = await createBackup(profile, { categories: ["config", "sessions"] });
    assert.equal(plainBk.manifest.hasEncryptedCredentials, false);
    assert.equal(
      plainBk.manifest.entries.some((e) => e.relPath.includes("credentials.json") || e.relPath.includes("project-code.ts")),
      false
    );

    // 2. 加密凭据备份
    const encBk = await createBackup(profile, {
      categories: ["config", "sessions"],
      includeEncryptedCredentials: true,
      passphrase: "strong-passphrase-123"
    });
    assert.equal(encBk.manifest.hasEncryptedCredentials, true);

    // 修改磁盘文件后测试选择性恢复与冲突策略
    await writeFile(join(homeDir, "models.json"), JSON.stringify({ version: 1, providers: { modified: {} } }), "utf8");
    await writeFile(join(profile.sessionsDir, "chat-1.jsonl"), "session-v2\n", "utf8");

    // 2a. 口令错误时在写盘前直接失败，不改动任何文件
    const badPwd = await restoreBackup(profile, encBk.backupPath, {
      categories: ["config"],
      restoreCredentials: true,
      passphrase: "wrong-passphrase"
    });
    assert.equal(badPwd.ok, false);
    assert.match(badPwd.error ?? "", /口令错误/);

    // 2b. 选择性恢复仅 sessions + 重命名策略（重名文件保留两份，config 不受影响）
    const renameRes = await restoreBackup(profile, plainBk.backupPath, {
      categories: ["sessions"],
      conflictStrategy: "rename"
    });
    assert.equal(renameRes.ok, true);
    assert.equal(renameRes.renamedFiles.length, 1);
    assert.equal(await readFile(renameRes.renamedFiles[0]!.renamedTo, "utf8"), "session-v1\n");
    assert.equal(await readFile(join(profile.sessionsDir, "chat-1.jsonl"), "utf8"), "session-v2\n");
    assert.match(await readFile(join(homeDir, "models.json"), "utf8"), /modified/);

    // 2c. 中途恢复失败触发原子回滚，确保不存在半恢复状态
    const interruptRes = await restoreBackup(profile, plainBk.backupPath, {
      categories: ["config", "sessions"],
      conflictStrategy: "overwrite",
      onBeforeWriteEntry(idx) {
        if (idx === 1) throw new Error("模拟磁盘写入中断");
      }
    });
    assert.equal(interruptRes.ok, false);
    assert.equal(interruptRes.rolledBack, true);
    // 第 0 个被写入的文件也已完整回滚到 modified
    assert.match(await readFile(join(homeDir, "models.json"), "utf8"), /modified/);
    assert.equal(await readFile(join(profile.sessionsDir, "chat-1.jsonl"), "utf8"), "session-v2\n");

    // 2d. 正确口令恢复凭据与配置
    await rm(join(homeDir, "credentials.json"));
    const fullRestore = await restoreBackup(profile, encBk.backupPath, {
      categories: ["config"],
      conflictStrategy: "overwrite",
      restoreCredentials: true,
      passphrase: "strong-passphrase-123"
    });
    assert.equal(fullRestore.ok, true);
    assert.equal(fullRestore.credentialsRestored, true);
    assert.match(await readFile(join(homeDir, "credentials.json"), "utf8"), /sk-secret-123/);

    // 3. 清理缓存不会删除工程源码
    const cleanRes = await cleanCategories(profile, ["cache"]);
    assert.equal(cleanRes.deletedFiles, 1);
    assert.equal(existsSync(join(workspaceDir, "src", "project-code.ts")), true);
  });
});

test("maintenance: 损坏备份、路径越界备份、符号链接逃逸与并发锁防护", async () => {
  await withIsolatedEnv(async ({ root, workspaceDir, profile }) => {
    // 1. 损坏备份文件（无效内容）
    const corruptPath = join(root, "corrupt.lincode-backup.json.gz");
    await writeFile(corruptPath, "not-a-valid-gzip-or-json", "utf8");
    const pCorrupt = await previewRestore(profile, corruptPath);
    assert.equal(pCorrupt.valid, false);

    // 2. 路径越界恶意备份（relPath 含 ../escape.txt）
    const evilArchive = gzipSync(
      Buffer.from(
        JSON.stringify({
          manifest: {
            formatVersion: 1,
            backupId: "evil1",
            productId: "lincode",
            productName: "LinCode",
            productVersion: "1.7.3",
            frameworkVersion: "1.7.3",
            workspaceStateDir: ".lincode",
            createdAt: new Date().toISOString(),
            categories: ["config"],
            fileCount: 1,
            totalBytes: 4,
            hasEncryptedCredentials: false,
            entries: [
              {
                category: "config",
                scope: "workspace",
                relPath: "../escape.txt",
                sizeBytes: 4,
                sha256: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
              }
            ],
            contentSha256: "bad"
          },
          files: { "workspace:../escape.txt": Buffer.from("test").toString("base64") }
        }),
        "utf8"
      )
    );
    const evilPath = join(root, "evil.lincode-backup.json.gz");
    await writeFile(evilPath, evilArchive);
    const pEvil = await previewRestore(profile, evilPath);
    assert.equal(pEvil.valid, false);
    assert.match(pEvil.errors[0] ?? "", /\.\./);

    // 3. 并发写入互斥锁串行化验证
    const events: string[] = [];
    await Promise.all([
      withMaintenanceLock(profile.lockFilePath, async () => {
        events.push("start-1");
        await new Promise((r) => setTimeout(r, 30));
        events.push("end-1");
      }),
      withMaintenanceLock(profile.lockFilePath, async () => {
        events.push("start-2");
        await new Promise((r) => setTimeout(r, 10));
        events.push("end-2");
      })
    ]);
    assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2"]);

    // 4. 工作区内符号链接文件不纳入普通采集（Windows 无权限创建符号链接时安全跳过）
    const outsideFile = join(root, "outside-secret.txt");
    await writeFile(outsideFile, "outside", "utf8");
    const pluginsDir = join(workspaceDir, ".lincode", "plugins");
    await mkdir(pluginsDir, { recursive: true });
    let symlinkCreated = false;
    try {
      await symlink(outsideFile, join(pluginsDir, "link.ts"));
      symlinkCreated = true;
    } catch {
      // Windows 未开启开发者模式时可能 EPERM，跳过该断言
    }
    if (symlinkCreated) {
      const inv = await inspectStorageInventory(profile);
      assert.equal(inv.categories.find((c) => c.id === "plugins")?.fileCount, 0);
    }
  });
});

test("maintenance: 下游产品隔离（LinCode 与 LinEDA 互不越界、跨产品备份拒绝）与三级恢复出厂设置", async () => {
  await withIsolatedEnv(async ({ root, workspaceDir, homeDir, profile: lincodeProfile }) => {
    const linedaHome = join(root, "lineda-home");
    await mkdir(linedaHome, { recursive: true });
    const linedaProfile = createMaintenanceProductProfile({
      productId: "lineda",
      productName: "LinEDA",
      productVersion: "2.0.0",
      workspaceDir,
      homeDir: linedaHome,
      workspaceStateDir: ".lineda",
      applicationRootDir: process.cwd(),
      factoryPluginIds: ["model-manager", "tools", "lineda-pcb"]
    });

    // 写入工程文件 + LinCode 数据 + LinEDA 数据
    await writeFile(join(workspaceDir, "board.eprj3"), "pcb-project", "utf8");
    await writeFile(join(homeDir, "models.json"), JSON.stringify({ version: 1, providers: { lc: {} } }), "utf8");
    await writeFile(join(linedaHome, "models.json"), JSON.stringify({ version: 1, providers: { eda: {} } }), "utf8");
    await mkdir(join(workspaceDir, ".lineda", "plugins"), { recursive: true });
    await writeFile(join(workspaceDir, ".lineda", "plugins", "custom.ts"), "export const x = 1;", "utf8");
    await writeFile(join(linedaHome, "credentials.json"), JSON.stringify({ EDA_KEY: "secret" }), "utf8");

    // 跨产品恢复必须被拒绝
    const lcBackup = await createBackup(lincodeProfile, { categories: ["config"] });
    const crossPreview = await previewRestore(linedaProfile, lcBackup.backupPath);
    assert.equal(crossPreview.compatible, false);
    assert.match(crossPreview.errors[0] ?? "", /产品标识不匹配/);

    // LinEDA 执行完整恢复出厂（不勾选凭据），先备份，且必须显式 confirm
    const needConfirm = await executeFactoryReset(linedaProfile, { level: "full-reset" });
    assert.equal(needConfirm.ok, false);

    const preview = await previewFactoryReset(linedaProfile, { level: "full-reset", clearCredentials: false });
    assert.ok(preview.willDelete.length >= 2);
    assert.ok(preview.willKeep.some((k) => k.includes("敏感 API 凭据")));

    const resetRes = await executeFactoryReset(linedaProfile, {
      level: "full-reset",
      confirm: true,
      backupFirst: true,
      clearCredentials: false
    });
    assert.equal(resetRes.ok, true);
    assert.ok(resetRes.backupPath && existsSync(resetRes.backupPath));
    // LinEDA 配置与自定义插件已清理，凭据保留，工程文件保留，LinCode 数据完全不受影响
    assert.equal(existsSync(join(linedaHome, "models.json")), false);
    assert.equal(existsSync(join(linedaHome, "credentials.json")), true);
    assert.equal(existsSync(join(workspaceDir, "board.eprj3")), true);
    assert.equal(existsSync(join(homeDir, "models.json")), true);
    assert.equal(existsSync(join(workspaceDir, ".lineda", "plugins-state.json")), true);
  });
});

test("maintenance: 独立 CLI 恢复入口与 Web /api/maintenance/* 接口端到端可用", async () => {
  await withIsolatedEnv(async ({ workspaceDir, homeDir, profile }) => {
    // 1. 独立 CLI（经 runBootstrap 直接拦截，在加载插件前执行）
    const stateDir = join(workspaceDir, ".lincode");
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "config.json"), "{ broken", "utf8");

    const logs: string[] = [];
    const code = await runMaintenanceCli(["repair", "--apply", "--json"], profile, {
      log: (l) => logs.push(l),
      error: (l) => logs.push(l)
    });
    assert.equal(code, 0);
    const parsedCli = JSON.parse(logs.join("\n")) as { ok: boolean; after: { canBootNormally: boolean } };
    assert.equal(parsedCli.ok, true);
    assert.equal(parsedCli.after.canBootNormally, true);

    // 验证 runBootstrap 在未装配插件状态下可直接执行 `repair --json`
    await runBootstrap({
      workspaceDir,
      homeDir,
      workspaceStateDir: ".lincode",
      argv: ["repair", "--json"]
    });

    // 2. Web /api/maintenance/* 端到端 HTTP 检查
    await writeFile(join(homeDir, "models.json"), JSON.stringify({ version: 1, providers: {} }), "utf8");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      {
        plugin: {
          id: "test-model",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ModelProviderKey],
          activate(ctx) {
            ctx.provide(ModelProviderKey, {
              name: "mock",
              async complete() {
                return { content: "ok", finishReason: "stop" };
              }
            });
          }
        }
      },
      { plugin: createMemorySessionPlugin() },
      { plugin: createReadOnlyPolicyPlugin() },
      { plugin: createToolsPlugin() },
      { plugin: createBasicContextPlugin() },
      { plugin: createAgentLoopPlugin(), config: { rootDir: workspaceDir, workspaceRules: false } },
      {
        plugin: createWebUiPlugin(),
        config: { host: "127.0.0.1", port: 0, cwd: workspaceDir, homeDir, workspaceStateDir: ".lincode" }
      }
    ]);
    try {
      const web = runtime.getService(WebServerServiceKey);
      const { url } = web.getInfo();
      const headers = {
        Authorization: `Bearer ${web.getAuthToken()}`,
        "Content-Type": "application/json"
      };

      const ovRes = await fetch(`${url}api/maintenance/overview`, { headers });
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as { ok: boolean; product: { productId: string } };
      assert.equal(ov.ok, true);
      assert.equal(ov.product.productId, "lincode");

      const bkRes = await fetch(`${url}api/maintenance/backups`, {
        method: "POST",
        headers,
        body: JSON.stringify({ categories: ["config"] })
      });
      assert.equal(bkRes.status, 200);
      const bk = (await bkRes.json()) as { ok: boolean; backupPath: string };
      assert.equal(bk.ok, true);

      const listRes = await fetch(`${url}api/maintenance/backups`, { headers });
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as { backups: { valid: boolean }[] };
      assert.equal(listed.backups.length, 1);
      assert.equal(listed.backups[0]?.valid, true);
      assert.ok((await listBackups(profile)).length >= 1);
    } finally {
      await runtime.shutdown();
    }
  });
});
