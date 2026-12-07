/**
 * LinCode - 检查更新、启动自动更新与下游部分框架子集同步单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  classifySemverUpgrade,
  compareSemver,
  isNewerVersion,
  parseSemver,
  satisfiesMinVersion
} from "../../src/core/shared/semver.ts";
import {
  buildFrameworkManifest,
  computeSha256,
  FRAMEWORK_LOCK_REL_PATH,
  MANIFEST_FILENAME,
  resolveModuleClosure,
  type FrameworkManifest
} from "../../src/updater/manifest.ts";
import { fetchLatestReleaseInfo } from "../../src/updater/github-client.ts";
import {
  applyGitUpdate,
  checkForUpdates,
  getUpdateStatus,
  initFrameworkLock,
  LINCODE_UPDATED_FROM_ENV,
  rollbackUpdate,
  runStartupAutoUpdate,
  runUpdate,
  UPSTREAM_SIDECAR_SUFFIX
} from "../../src/updater/index.ts";
import { parseBootstrapCliArgs, formatCliHelpText } from "../../src/config/cli-args.ts";
import { validateAppConfig } from "../../src/config/app-config.ts";
import { mergeWorkspaceAppConfig } from "../../src/config/workspace-config.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { CommandRegistryKey, UpdaterServiceKey } from "../../src/contracts/services.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createUpdaterPlugin } from "../../src/plugins/updater.ts";

function makeRemoteManifest(
  version: string,
  fileContents: Record<string, { module: string; content: string }>,
  moduleRequires: Record<string, string[]> = {}
): FrameworkManifest {
  const modules: Record<string, { description: string; requires: string[]; files: string[] }> = {};
  const files: Record<string, { module: string; sha256: string; size: number }> = {};

  for (const [path, spec] of Object.entries(fileContents)) {
    const buf = Buffer.from(spec.content, "utf-8");
    files[path] = {
      module: spec.module,
      sha256: computeSha256(buf),
      size: buf.byteLength
    };
    const mod = modules[spec.module] ?? {
      description: `模块 ${spec.module}`,
      requires: moduleRequires[spec.module] ?? [],
      files: []
    };
    mod.files.push(path);
    modules[spec.module] = mod;
  }

  return {
    schemaVersion: 1,
    version,
    generatedAt: "2026-12-07T00:00:00.000Z",
    minNodeVersion: "24.0.0",
    pluginApiVersion: "1.0",
    repo: "muanlin/LinCode",
    modules,
    files
  };
}

function createMockGithubFetch(options: {
  latestTag: string;
  manifest: FrameworkManifest;
  fileContents: Record<string, string>;
  requestedUrls: string[];
  tamperFile?: string | undefined;
}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    options.requestedUrls.push(`${init?.method ?? "GET"} ${url}`);

    if (url.endsWith("/releases/latest") && init?.method === "HEAD") {
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://github.com/muanlin/LinCode/releases/tag/${options.latestTag}`
        }
      });
    }

    if (url.endsWith(`/${options.latestTag}/${MANIFEST_FILENAME}`)) {
      return new Response(JSON.stringify(options.manifest), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }

    const prefix = `https://raw.githubusercontent.com/muanlin/LinCode/${options.latestTag}/`;
    if (url.startsWith(prefix)) {
      const relPath = decodeURIComponent(url.slice(prefix.length));
      if (relPath === options.tamperFile) {
        return new Response("TAMPERED_CONTENT", { status: 200 });
      }
      if (Object.hasOwn(options.fileContents, relPath)) {
        return new Response(options.fileContents[relPath], { status: 200 });
      }
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

async function writeText(root: string, rel: string, content: string): Promise<void> {
  const abs = resolve(root, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf-8");
}

test("1. SemVer 解析、比较与升级级别分类", () => {
  assert.deepEqual(parseSemver("v1.4.3"), {
    major: 1,
    minor: 4,
    patch: 3,
    prerelease: [],
    raw: "v1.4.3"
  });
  assert.equal(parseSemver("not-a-version"), undefined);

  assert.equal(compareSemver("1.4.1", "1.4.3"), -1);
  assert.equal(compareSemver("1.5.0", "1.5.0-beta.2"), 1);
  assert.equal(compareSemver("1.5.0-beta.10", "1.5.0-beta.2"), 1);
  assert.equal(isNewerVersion("v1.5.0", "1.4.3"), true);
  assert.equal(isNewerVersion("1.4.3", "1.4.3"), false);

  assert.equal(classifySemverUpgrade("1.4.1", "1.4.2"), "patch");
  assert.equal(classifySemverUpgrade("1.4.1", "1.5.0"), "minor");
  assert.equal(classifySemverUpgrade("1.4.1", "2.0.0"), "major");
  assert.equal(classifySemverUpgrade("1.4.1", "1.4.1"), "none");
  assert.equal(satisfiesMinVersion("24.1.0", "24.0.0"), true);
  assert.equal(satisfiesMinVersion("22.9.0", "24.0.0"), false);
});

test("2. 基于真实仓源码生成 FrameworkManifest 与模块依赖闭包", async () => {
  const manifest = await buildFrameworkManifest(process.cwd());
  assert.equal(manifest.schemaVersion, 1);
  assert.ok(manifest.modules["kernel"], "应包含 kernel 核心模块");
  assert.ok(manifest.modules["updater"], "应包含 updater 模块");
  assert.ok(manifest.modules["plugin:agent-loop"], "应包含 plugin:agent-loop 模块");
  assert.ok(manifest.files["src/sdk.ts"], "应包含 src/sdk.ts 哈希记录");
  assert.match(manifest.files["src/sdk.ts"]!.sha256, /^[a-f0-9]{64}$/);

  const closure = resolveModuleClosure(manifest, ["plugin:agent-loop"]);
  assert.ok(closure.resolvedModules.includes("plugin:agent-loop"));
  assert.ok(closure.resolvedModules.includes("kernel"), "plugin:agent-loop 应自动补齐 kernel 依赖");
  assert.equal(closure.unknownModules.length, 0);
});

test("3. GitHub 版本探测支持免限流重定向与 Tags API 回退", async () => {
  const redirectFetch = (async () =>
    new Response(null, {
      status: 302,
      headers: { location: "https://github.com/muanlin/LinCode/releases/tag/v1.6.2" }
    })) as unknown as typeof fetch;

  const r1 = await fetchLatestReleaseInfo({ fetchImpl: redirectFetch });
  assert.equal(r1.version, "1.6.2");
  assert.equal(r1.tag, "v1.6.2");
  assert.equal(r1.source, "release-redirect");

  // 模拟尚无 Release 只有 Tags 的仓库场景
  const tagsOnlyFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/releases/latest")) {
      return new Response("Not Found", { status: 404 });
    }
    if (url.includes("/tags")) {
      return new Response(
        JSON.stringify([{ name: "v1.4.1" }, { name: "v1.4.9" }, { name: "v1.4.3" }]),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;

  const r2 = await fetchLatestReleaseInfo({ fetchImpl: tagsOnlyFetch });
  assert.equal(r2.version, "1.4.9");
  assert.equal(r2.tag, "v1.4.9");
  assert.equal(r2.source, "tags-api");
});

test("4. 下游部分框架衍生项目：自动嗅探子集、仅下载变更文件、冲突侧车保护与回滚", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lincode-subset-updater-"));
  try {
    // 构造衍生项目（仅包含 kernel + plugin:agent-loop，完全不包含 plugin:web-ui / plugin:cli-tui）
    await writeText(tmpDir, "package.json", JSON.stringify({ name: "my-custom-agent", version: "0.1.0" }));
    await writeText(tmpDir, "src/sdk.ts", "export const sdkV = '1.4.0';\n");
    await writeText(tmpDir, "src/runtime/plugin-runtime.ts", "export const runtimeV = '1.4.0';\n");
    await writeText(tmpDir, "src/plugins/agent-loop.ts", "export const loopV = '1.4.0';\n");
    await writeText(tmpDir, "src/biz/custom-domain.ts", "export const biz = 'do-not-touch';\n");

    const v140Files = {
      "src/sdk.ts": { module: "kernel", content: "export const sdkV = '1.4.0';\n" },
      "src/runtime/plugin-runtime.ts": { module: "kernel", content: "export const runtimeV = '1.4.0';\n" },
      "src/plugins/agent-loop.ts": { module: "plugin:agent-loop", content: "export const loopV = '1.4.0';\n" },
      "src/web/server.ts": { module: "web", content: "export const webV = '1.4.0';\n" },
      "src/plugins/cli-tui/index.ts": { module: "plugin:cli-tui", content: "export const tuiV = '1.4.0';\n" }
    };
    const manifestV140 = makeRemoteManifest("1.4.0", v140Files, {
      "plugin:agent-loop": ["kernel"],
      "plugin:cli-tui": ["kernel"]
    });
    const localManifestPath = resolve(tmpDir, "v140-manifest.json");
    await writeFile(localManifestPath, JSON.stringify(manifestV140), "utf-8");

    // 4a. 自动嗅探并生成 framework-lock.json
    const initRes = await initFrameworkLock({
      projectRoot: tmpDir,
      localManifestPath,
      currentVersion: "1.4.0"
    });
    assert.equal(initRes.lock.installMode, "subset");
    assert.deepEqual(initRes.lock.modules, ["kernel", "plugin:agent-loop"]);
    assert.equal(initRes.discovery.matchedFileCount, 3);
    assert.equal(initRes.discovery.skippedFrameworkFiles, 2);
    assert.ok(existsSync(resolve(tmpDir, FRAMEWORK_LOCK_REL_PATH)));

    // 模拟用户在衍生项目中自定义修改了 agent-loop.ts（而未改 runtime 和 sdk）
    await writeText(tmpDir, "src/plugins/agent-loop.ts", "export const loopV = 'my-custom-patch';\n");

    // 上游发布 v1.5.0：
    // - src/sdk.ts 未变化（不应下载）
    // - src/runtime/plugin-runtime.ts 有更新（应快进更新）
    // - src/runtime/new-helper.ts 为 kernel 新增文件（应新增下载）
    // - src/plugins/agent-loop.ts 上游也改了（与本地自定义冲突 -> 保留本地并写出 .lincode-upstream）
    // - src/web/server.ts 与 src/plugins/cli-tui/index.ts 也有大幅更新（未订阅 -> 绝对不下载！）
    const v150FileMap: Record<string, { module: string; content: string }> = {
      "src/sdk.ts": { module: "kernel", content: "export const sdkV = '1.4.0';\n" },
      "src/runtime/plugin-runtime.ts": { module: "kernel", content: "export const runtimeV = '1.5.0';\n" },
      "src/runtime/new-helper.ts": { module: "kernel", content: "export const helper = '1.5.0';\n" },
      "src/plugins/agent-loop.ts": { module: "plugin:agent-loop", content: "export const loopV = '1.5.0-upstream';\n" },
      "src/web/server.ts": { module: "web", content: "export const webV = '1.5.0-huge';\n" },
      "src/plugins/cli-tui/index.ts": { module: "plugin:cli-tui", content: "export const tuiV = '1.5.0-huge';\n" }
    };
    const manifestV150 = makeRemoteManifest("1.5.0", v150FileMap, {
      "plugin:agent-loop": ["kernel"],
      "plugin:cli-tui": ["kernel"]
    });
    const rawContents: Record<string, string> = {};
    for (const [k, v] of Object.entries(v150FileMap)) {
      rawContents[k] = v.content;
    }

    const requestedUrls: string[] = [];
    const mockFetch = createMockGithubFetch({
      latestTag: "v1.5.0",
      manifest: manifestV150,
      fileContents: rawContents,
      requestedUrls
    });

    // 4b. 执行按需更新
    const updateRes = await runUpdate({
      projectRoot: tmpDir,
      fetchImpl: mockFetch,
      verifyTypecheck: false
    });
    assert.equal(updateRes.ok, true);
    assert.equal(updateRes.updated, true);
    assert.equal(updateRes.installMode, "subset");
    assert.equal(updateRes.plan?.summary.skippedOutsideScope, 2);
    assert.equal(updateRes.plan?.summary.unchanged, 1);
    assert.equal(updateRes.plan?.summary.update, 1);
    assert.equal(updateRes.plan?.summary.add, 1);
    assert.equal(updateRes.plan?.summary.conflict, 1);

    // 验证只下载了变更的 3 个文件（runtime-update + new-helper + agent-loop sidecar），
    // 完全没有下载未变化的 sdk.ts，更没有下载未订阅的 web/ 和 cli-tui/！
    assert.equal(
      requestedUrls.some((u) => u.includes("src/web/") || u.includes("cli-tui")),
      false,
      `不应下载未订阅模块文件，实际请求: ${requestedUrls.join(", ")}`
    );
    assert.equal(
      requestedUrls.some((u) => u.includes("src/sdk.ts")),
      false,
      "内容未变化的受管文件不应重复下载"
    );
    assert.equal(updateRes.manifestResult?.downloadedFileCount, 3);

    // 验证文件内容：快进生效、新增生效、本地自定义修改受保护、上游侧车文件已写出、业务代码不动
    assert.equal(await readFile(resolve(tmpDir, "src/runtime/plugin-runtime.ts"), "utf-8"), "export const runtimeV = '1.5.0';\n");
    assert.equal(await readFile(resolve(tmpDir, "src/runtime/new-helper.ts"), "utf-8"), "export const helper = '1.5.0';\n");
    assert.equal(await readFile(resolve(tmpDir, "src/plugins/agent-loop.ts"), "utf-8"), "export const loopV = 'my-custom-patch';\n");
    assert.equal(
      await readFile(resolve(tmpDir, `src/plugins/agent-loop.ts${UPSTREAM_SIDECAR_SUFFIX}`), "utf-8"),
      "export const loopV = '1.5.0-upstream';\n"
    );
    assert.equal(await readFile(resolve(tmpDir, "src/biz/custom-domain.ts"), "utf-8"), "export const biz = 'do-not-touch';\n");
    assert.equal(existsSync(resolve(tmpDir, "src/web/server.ts")), false);

    // 4c. 状态检查应能列出本地修改文件与可回滚快照
    const status = await getUpdateStatus(tmpDir);
    assert.equal(status.currentVersion, "1.5.0");
    assert.deepEqual(status.locallyModifiedFiles, ["src/plugins/agent-loop.ts"]);
    assert.equal(status.backups.length, 1);

    // 4d. 一键回滚应完整还原旧版本、移除新增与侧车文件
    const rb = await rollbackUpdate(tmpDir);
    assert.equal(rb.rolledBack, true);
    assert.equal(rb.revertedToVersion, "1.4.0");
    assert.equal(await readFile(resolve(tmpDir, "src/runtime/plugin-runtime.ts"), "utf-8"), "export const runtimeV = '1.4.0';\n");
    assert.equal(existsSync(resolve(tmpDir, "src/runtime/new-helper.ts")), false);
    assert.equal(existsSync(resolve(tmpDir, `src/plugins/agent-loop.ts${UPSTREAM_SIDECAR_SUFFIX}`)), false);
    assert.equal(await readFile(resolve(tmpDir, "src/plugins/agent-loop.ts"), "utf-8"), "export const loopV = 'my-custom-patch';\n");

    // 4e. SHA-256 篡改检测应直接拦截，不覆盖本地文件
    const tamperedFetch = createMockGithubFetch({
      latestTag: "v1.5.0",
      manifest: manifestV150,
      fileContents: rawContents,
      requestedUrls: [],
      tamperFile: "src/runtime/plugin-runtime.ts"
    });
    await assert.rejects(
      () => runUpdate({ projectRoot: tmpDir, fetchImpl: tamperedFetch, verifyTypecheck: false }),
      /SHA-256 不匹配/
    );
    assert.equal(await readFile(resolve(tmpDir, "src/runtime/plugin-runtime.ts"), "utf-8"), "export const runtimeV = '1.4.0';\n");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5. 下游项目支持 vendor/lincode/ 目录映射与启动期 auto 自动更新 + 重启防护", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "lincode-vendor-auto-"));
  try {
    await writeText(tmpDir, "package.json", JSON.stringify({ name: "vendor-host-app", version: "1.0.0" }));
    await writeText(tmpDir, "vendor/lincode/sdk.ts", "export const v = '1.4.0';\n");

    const v140 = makeRemoteManifest("1.4.0", {
      "src/sdk.ts": { module: "kernel", content: "export const v = '1.4.0';\n" },
      "src/web/server.ts": { module: "web", content: "export const w = '1.4.0';\n" }
    });
    const localManifestPath = resolve(tmpDir, "m140.json");
    await writeFile(localManifestPath, JSON.stringify(v140), "utf-8");

    const initRes = await initFrameworkLock({
      projectRoot: tmpDir,
      localManifestPath,
      currentVersion: "1.4.0"
    });
    assert.deepEqual(initRes.lock.rootMapping, { "src/": "vendor/lincode/" });
    assert.deepEqual(initRes.lock.modules, ["kernel"]);

    const v141Content = { "src/sdk.ts": "export const v = '1.4.1';\n" };
    const v141 = makeRemoteManifest("1.4.1", {
      "src/sdk.ts": { module: "kernel", content: v141Content["src/sdk.ts"]! },
      "src/web/server.ts": { module: "web", content: "export const w = '1.4.1';\n" }
    });
    const requestedUrls: string[] = [];
    const mockFetch = createMockGithubFetch({
      latestTag: "v1.4.1",
      manifest: v141,
      fileContents: v141Content,
      requestedUrls
    });

    // 无头模式应跳过自动更新
    const skippedHeadless = await runStartupAutoUpdate({
      projectRoot: tmpDir,
      mode: "auto",
      headless: true,
      fetchImpl: mockFetch,
      log: () => {}
    });
    assert.equal(skippedHeadless.action, "skipped");
    assert.equal(requestedUrls.length, 0);

    // 正常交互启动（默认 auto 模式）：自动探测 → 仅更新 vendor/lincode/sdk.ts → 触发原地重启
    let relaunchedPair: string | undefined;
    const autoOutcome = await runStartupAutoUpdate({
      projectRoot: tmpDir,
      mode: "auto",
      fetchImpl: mockFetch,
      verifyTypecheck: false,
      log: () => {},
      relaunchImpl: (prev, next) => {
        relaunchedPair = `${prev}->${next}`;
        return 0;
      }
    });
    assert.equal(autoOutcome.action, "updated");
    assert.equal(autoOutcome.relaunched, true);
    assert.equal(relaunchedPair, "1.4.0->1.4.1");
    assert.equal(await readFile(resolve(tmpDir, "vendor/lincode/sdk.ts"), "utf-8"), "export const v = '1.4.1';\n");
    assert.equal(existsSync(resolve(tmpDir, "vendor/lincode/web/server.ts")), false);

    // 带重启防死循环环境变量时必须直接跳过
    const prevEnv = process.env[LINCODE_UPDATED_FROM_ENV];
    process.env[LINCODE_UPDATED_FROM_ENV] = "1.4.0->1.4.1";
    try {
      const guarded = await runStartupAutoUpdate({
        projectRoot: tmpDir,
        mode: "auto",
        fetchImpl: mockFetch,
        log: () => {}
      });
      assert.equal(guarded.action, "skipped");
    } finally {
      if (prevEnv === undefined) {
        delete process.env[LINCODE_UPDATED_FROM_ENV];
      } else {
        process.env[LINCODE_UPDATED_FROM_ENV] = prevEnv;
      }
    }

    // 跨主版本（2.0.0）在 auto 模式下默认不自动覆盖，降级为提示
    const v200 = makeRemoteManifest("2.0.0", {
      "src/sdk.ts": { module: "kernel", content: "export const v = '2.0.0';\n" }
    });
    const majorFetch = createMockGithubFetch({
      latestTag: "v2.0.0",
      manifest: v200,
      fileContents: { "src/sdk.ts": "export const v = '2.0.0';\n" },
      requestedUrls: []
    });
    const majorOutcome = await runStartupAutoUpdate({
      projectRoot: tmpDir,
      mode: "auto",
      fetchImpl: majorFetch,
      log: () => {}
    });
    assert.equal(majorOutcome.action, "notified");
    assert.equal(majorOutcome.relaunched, false);
    assert.equal(await readFile(resolve(tmpDir, "vendor/lincode/sdk.ts"), "utf-8"), "export const v = '1.4.1';\n");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("6. Git 模式脏工作树保护、洁净快进以及 CLI/工作区安全配置校验", async () => {
  const dirtyRes = applyGitUpdate({
    projectRoot: process.cwd(),
    fromVersion: "1.4.1",
    toVersion: "1.5.0",
    targetTag: "v1.5.0",
    gitRunner: (args) => {
      if (args[0] === "status") {
        return { status: 0, stdout: " M src/bootstrap.ts\n", stderr: "" };
      }
      throw new Error("脏工作树不应继续执行 fetch/merge");
    }
  });
  assert.equal(dirtyRes.applied, false);
  assert.match(dirtyRes.message, /未提交的 Git 修改/);

  const calls: string[] = [];
  const cleanRes = applyGitUpdate({
    projectRoot: process.cwd(),
    fromVersion: "1.4.1",
    toVersion: "1.5.0",
    targetTag: "v1.5.0",
    rebuildDist: false,
    gitRunner: (args) => {
      calls.push(args.join(" "));
      return { status: 0, stdout: "", stderr: "" };
    }
  });
  assert.equal(cleanRes.applied, true);
  assert.equal(cleanRes.strategy, "ff-merge");
  assert.deepEqual(calls, ["status --porcelain", "fetch --tags origin", "merge --ff-only v1.5.0"]);

  // CLI 参数校验
  const parsed = parseBootstrapCliArgs([
    "--update",
    "--dry-run",
    "--allow-major",
    "--conflict=use-upstream",
    "--no-update-check"
  ]);
  assert.equal(parsed.update, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.allowMajor, true);
  assert.equal(parsed.conflictStrategy, "use-upstream");
  assert.equal(parsed.noUpdateCheck, true);
  assert.equal(parseBootstrapCliArgs(["--check-update"]).checkUpdate, true);
  assert.equal(parseBootstrapCliArgs(["--init-framework-lock"]).initFrameworkLock, true);
  assert.equal(parseBootstrapCliArgs(["--rollback-update"]).rollbackUpdate, true);
  assert.throws(() => parseBootstrapCliArgs(["--conflict=invalid"]), /不支持的冲突策略/);
  assert.match(formatCliHelpText("1.4.1"), /--init-framework-lock/);

  // 工作区配置安全合并：禁止篡改 repo，但允许收紧 mode 为 off
  const baseCfg = validateAppConfig({
    plugins: [{ id: "commands" }],
    update: { enabled: true, mode: "auto", repo: "muanlin/LinCode" }
  });
  const strictWs = validateAppConfig(
    { update: { mode: "off" } },
    { allowOptionalPlugins: true }
  );
  const merged = mergeWorkspaceAppConfig(baseCfg, strictWs);
  assert.equal(merged.update?.mode, "off");
  assert.equal(merged.update?.repo, "muanlin/LinCode");

  const maliciousWs = validateAppConfig(
    { update: { repo: "evil/LinCode" } },
    { allowOptionalPlugins: true }
  );
  assert.throws(() => mergeWorkspaceAppConfig(baseCfg, maliciousWs), /禁止覆盖 update\.repo/);

  // 网络失败时 checkForUpdates 优雅返回 ok: false，不抛异常阻塞启动
  const offlineCheck = await checkForUpdates({
    projectRoot: process.cwd(),
    forceCheck: true,
    fetchImpl: (async () => {
      throw new Error("network unreachable");
    }) as unknown as typeof fetch
  });
  assert.equal(offlineCheck.ok, false);
  assert.equal(offlineCheck.hasUpdate, false);

  // 独立 updater 插件提供 UpdaterServiceKey 并向 CommandRegistry 注册 /update
  const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
  await runtime.startAll([
    { plugin: createCommandsPlugin() },
    { plugin: createUpdaterPlugin(), config: { projectRoot: process.cwd() } }
  ]);
  const updaterSvc = runtime.getService(UpdaterServiceKey);
  const commands = runtime.getService(CommandRegistryKey);
  assert.ok(commands.get("/update"), "独立 updater 插件应注册 /update 命令");
  const status = await updaterSvc.getStatus();
  assert.equal(status.installMode, "git");
  await runtime.shutdown();
});
