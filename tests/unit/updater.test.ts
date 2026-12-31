/**
 * LinCode - 通用参数化更新器单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applySeaBinaryUpdate,
  checkForUpdates,
  detectInstallMode,
  resolveSeaAssetName,
  runUpdate,
  sanitizeReleaseNotes
} from "../../src/updater/index.ts";
import { createUpdaterPlugin } from "../../src/plugins/updater.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import { CommandRegistryKey, UpdaterServiceKey, WebServerServiceKey, type WebPluginRoute, type WebSettingsSectionSpec } from "../../src/contracts/services.ts";

test("通用参数化更新器", async (t) => {
  await t.test("resolveSeaAssetName 支持自定义产品前缀", () => {
    assert.equal(resolveSeaAssetName("win32", "x64"), "lincode-win-x64.exe");
    assert.equal(resolveSeaAssetName("win32", "x64", "lineda"), "lineda-win-x64.exe");
    assert.equal(resolveSeaAssetName("linux", "arm64", "lineda"), "lineda-linux-arm64");
  });

  await t.test("checkForUpdates 支持下游产品与底层框架双版本检测及缓存", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-chk-"));
    const cacheFile = join(dir, "cache.json");
    let calls = 0;
    const mockFetch = (async (input: string | URL | Request) => {
      calls += 1;
      const url = String(input);
      const tag = url.includes("LinEDA") ? "v1.5.0" : "v1.8.0";
      return new Response(
        JSON.stringify({ tag_name: tag, html_url: `https://github.com/example/${tag}`, body: "notes" }),
        { status: 200 }
      );
    }) as typeof fetch;

    try {
      const res1 = await checkForUpdates({
        productName: "LinEDA",
        currentVersion: "1.4.3",
        repo: "muanlin/LinEDA",
        frameworkName: "LinCode",
        frameworkRepo: "muanlin/LinCode",
        frameworkVersion: "1.7.2",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockFetch
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.hasUpdate, true);
      assert.equal(res1.latestVersion, "1.5.0");
      assert.equal(res1.hasFrameworkUpdate, true);
      assert.equal(res1.frameworkLatestVersion, "1.8.0");
      assert.equal(res1.fromCache, false);
      assert.equal(calls, 2);

      const res2 = await checkForUpdates({
        productName: "LinEDA",
        currentVersion: "1.4.3",
        repo: "muanlin/LinEDA",
        frameworkName: "LinCode",
        frameworkRepo: "muanlin/LinCode",
        frameworkVersion: "1.7.2",
        cacheFile,
        fetchImpl: mockFetch
      });
      assert.equal(res2.fromCache, true);
      assert.equal(calls, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("applySeaBinaryUpdate 校验 PE 头、SHA-256 并原子替换", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-sea-"));
    const exe = join(dir, "app.exe");
    const payload = Buffer.from("MZ-new-binary-payload-v2");
    const sha256 = createHash("sha256").update(payload).digest("hex");
    try {
      await writeFile(exe, Buffer.from("MZ-old-binary"));
      const dry = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode", tag: "v2.0.0", execPath: exe, platform: "win32", arch: "x64", dryRun: true
      });
      assert.equal(dry.ok, true);
      assert.equal(dry.updated, false);

      const badPe = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode", tag: "v2.0.0", execPath: exe, platform: "win32", arch: "x64",
        fetchImpl: (async () => new Response("NOT-PE", { status: 200 })) as typeof fetch
      });
      assert.equal(badPe.ok, false);

      const badHash = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode", tag: "v2.0.0", execPath: exe, platform: "win32", arch: "x64",
        expectedSha256: "0".repeat(64),
        fetchImpl: (async () => new Response(new Uint8Array(payload), { status: 200 })) as typeof fetch
      });
      assert.equal(badHash.ok, false);

      const ok = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode", tag: "v2.0.0", execPath: exe, platform: "win32", arch: "x64",
        expectedSha256: sha256,
        fetchImpl: (async () => new Response(new Uint8Array(payload), { status: 200 })) as typeof fetch
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.updated, true);
      assert.equal((await readFile(exe)).toString("utf-8"), payload.toString("utf-8"));
      assert.equal((await readFile(`${exe}.old`)).toString("utf-8"), "MZ-old-binary");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("createUpdaterPlugin 提供 UpdaterServiceKey 与 /update 命令", async () => {
    const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt.startAll([
      { plugin: createCommandsPlugin() },
      {
        plugin: createUpdaterPlugin({
          productName: "DemoApp",
          currentVersion: "1.0.0",
          repo: "example/demo",
          fetchImpl: (async () => new Response(JSON.stringify({ tag_name: "v1.2.0" }), { status: 200 })) as typeof fetch
        })
      }
    ]);
    const logs: string[] = [];
    const io = { info: (m: string) => logs.push(m), warn: (m: string) => logs.push(m), error: (m: string) => logs.push(m), raw: (m: string) => logs.push(m) };
    const cmds = rt.getService(CommandRegistryKey);
    assert.equal(await cmds.execute("/update check", process.cwd(), io), true);
    assert.ok(logs.some((l) => l.includes("DemoApp") && l.includes("1.2.0")));
    const st = await rt.getService(UpdaterServiceKey).getStatus();
    assert.equal(st.available?.hasUpdate, true);
    assert.equal(st.available?.primaryKind, "full");
    await rt.shutdown();
  });

  await t.test("createUpdaterPlugin 在无 frameworkRepo 时隐藏框架更新，在下游模式时自动开启", async () => {
    const createFakeWeb = () => {
      const routes = new Map<string, WebPluginRoute>();
      const sections = new Map<string, WebSettingsSectionSpec>();
      return {
        routes,
        sections,
        plugin: {
          id: "fake-web",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [WebServerServiceKey],
          activate(ctx: import("../../src/contracts/plugin.ts").PluginContext) {
            ctx.provide(WebServerServiceKey, {
              getInfo: () => ({ url: "http://127.0.0.1:0", host: "127.0.0.1", port: 0, allowRemote: false, running: true, connectedClients: 0 }),
              getAuthToken: () => "tok",
              registerRoute(r: WebPluginRoute) {
                const key = `${r.method} ${r.pluginId}/${r.subpath}`;
                routes.set(key, r);
                return () => { routes.delete(key); };
              },
              registerSettingsSection(s: WebSettingsSectionSpec) {
                sections.set(s.id, s);
                return () => { sections.delete(s.id); };
              }
            });
          }
        }
      };
    };

    const standaloneWeb = createFakeWeb();
    const rt1 = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt1.startAll([
      { plugin: standaloneWeb.plugin },
      { plugin: createUpdaterPlugin({ productName: "LinCode", currentVersion: "1.7.2", repo: "muanlin/LinCode" }) }
    ]);
    const st1Res = await standaloneWeb.routes.get("GET lincode-updater/status")!.handler({ method: "GET", pathname: "/api/plugins/lincode-updater/status", query: new URLSearchParams(), body: undefined });
    const st1 = st1Res.body as Record<string, unknown>;
    assert.equal(st1["ok"], true);
    assert.equal(st1["hasFramework"], false);
    assert.equal(st1["framework"], undefined);
    assert.ok(st1["product"]);
    assert.equal(standaloneWeb.routes.has("POST lincode-updater/update-rely"), false);
    const sec1 = standaloneWeb.sections.get("lincode-updater")!;
    assert.equal(sec1.actions?.some((a) => a.id === "update-rely"), false);
    await rt1.shutdown();

    const downstreamWeb = createFakeWeb();
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      const tag = url.includes("LinEDA") ? "v1.5.0" : "v1.8.0";
      return new Response(JSON.stringify({ tag_name: tag, body: "notes" }), { status: 200 });
    }) as typeof fetch;
    const rt2 = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt2.startAll([
      { plugin: downstreamWeb.plugin },
      {
        plugin: createUpdaterPlugin({
          productName: "LinEDA",
          currentVersion: "1.4.3",
          repo: "muanlin/LinEDA",
          frameworkName: "LinCode",
          frameworkRepo: "muanlin/LinCode",
          frameworkVersion: "1.7.2",
          routePrefix: "lineda-updater",
          fetchImpl: mockFetch
        })
      }
    ]);
    assert.equal(downstreamWeb.routes.has("POST lineda-updater/update-rely"), true);
    const sec2 = downstreamWeb.sections.get("lineda-updater")!;
    assert.equal(sec2.actions?.some((a) => a.id === "update-rely"), true);
    const chkRes = await downstreamWeb.routes.get("POST lineda-updater/check")!.handler({ method: "POST", pathname: "/api/plugins/lineda-updater/check", query: new URLSearchParams(), body: undefined });
    const chkBody = chkRes.body as { state?: { hasFramework?: boolean; product?: { hasUpdate?: boolean }; framework?: { hasUpdate?: boolean } } };
    assert.equal(chkBody.state?.hasFramework, true);
    assert.equal(chkBody.state?.product?.hasUpdate, true);
    assert.equal(chkBody.state?.framework?.hasUpdate, true);
    await rt2.shutdown();
  });

  await t.test("sanitizeReleaseNotes 剥离签名页脚且保留超过 1200 字的更新说明", () => {
    const longLine = "长更新说明内容。".repeat(200);
    const raw = `[1.7.4] - 2026-12-30\n\n### 新增\n- ${longLine}\n\n---\n<!-- lincode-release-footer -->\n### Code signing policy\nFree code signing provided by SignPath.io`;
    const cleaned = sanitizeReleaseNotes(raw);
    assert.ok(cleaned.length > 1200);
    assert.doesNotMatch(cleaned, /Code signing policy/);
    assert.doesNotMatch(cleaned, /lincode-release-footer/);
    assert.ok(cleaned.startsWith("[1.7.4] - 2026-12-30"));
  });

  await t.test("checkForUpdates 与 /check 路由透传 publishedAt 并支持 forceCheck=false", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-pub-"));
    const cacheFile = join(dir, "cache.json");
    let calls = 0;
    const mockFetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          tag_name: "v1.7.4",
          published_at: "2026-12-30T10:00:00Z",
          body: "[1.7.4] - 2026-12-30\n\n### 新增\n- 提醒功能"
        }),
        { status: 200 }
      );
    }) as typeof fetch;
    try {
      const res1 = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.7.3",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockFetch
      });
      assert.equal(res1.publishedAt, "2026-12-30T10:00:00Z");
      assert.equal(calls, 1);

      const res2 = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.7.3",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: false,
        fetchImpl: mockFetch
      });
      assert.equal(res2.fromCache, true);
      assert.equal(res2.publishedAt, "2026-12-30T10:00:00Z");
      assert.equal(calls, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("checkForUpdates 不将同基线 -wip/-dev 开发版误判为落后于正式版", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-dev-"));
    const cacheFile = join(dir, "cache.json");
    const mockRelease = (tag: string) =>
      (async () => new Response(JSON.stringify({ tag_name: tag, body: "notes" }), { status: 200 })) as typeof fetch;

    try {
      const wipSame = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.8.0-wip.0.13",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockRelease("v1.8.0")
      });
      assert.equal(wipSame.hasUpdate, false);

      const devSame = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.8.0-dev.gf795465",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockRelease("v1.8.0")
      });
      assert.equal(devSame.hasUpdate, false);

      const wipOlder = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.8.0-wip.0.13",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockRelease("v1.8.1")
      });
      assert.equal(wipOlder.hasUpdate, true);

      const rcOlder = await checkForUpdates({
        productName: "LinCode",
        currentVersion: "1.8.0-rc.1",
        repo: "muanlin/LinCode",
        cacheFile,
        forceCheck: true,
        fetchImpl: mockRelease("v1.8.0")
      });
      assert.equal(rcOlder.hasUpdate, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("applySeaBinaryUpdate 上报 download/verify/install/restart 步骤进度", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-prog-"));
    const exe = join(dir, "app.exe");
    const payload = Buffer.from("MZ-streaming-payload-v3");
    const events: Array<{ stepId: string; percent?: number | undefined; detail?: string | undefined }> = [];
    try {
      await writeFile(exe, Buffer.from("MZ-old"));
      const ok = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode",
        tag: "v3.0.0",
        execPath: exe,
        platform: "win32",
        arch: "x64",
        fetchImpl: (async () =>
          new Response(new Uint8Array(payload), {
            status: 200,
            headers: { "content-length": String(payload.length) }
          })) as typeof fetch,
        onProgress: (ev) => events.push({ stepId: ev.stepId, percent: ev.percent, detail: ev.detail })
      });
      assert.equal(ok.ok, true);
      assert.equal(ok.updated, true);
      assert.ok(events.some((e) => e.stepId === "download" && e.percent === 100));
      assert.ok(events.some((e) => e.stepId === "verify"));
      assert.ok(events.some((e) => e.stepId === "install"));
      assert.ok(events.some((e) => e.stepId === "restart"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("createUpdaterPlugin 异步启动 POST /update-full 并上报带 steps 的进度事件", async () => {
    const routes = new Map<string, WebPluginRoute>();
    const progressEvents: Array<{ status?: string; percent?: number; steps?: Array<{ id: string; status: string }> }> = [];
    const fakeWeb = {
      id: "fake-web-progress",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [WebServerServiceKey],
      activate(ctx: import("../../src/contracts/plugin.ts").PluginContext) {
        ctx.provide(WebServerServiceKey, {
          getInfo: () => ({ url: "http://127.0.0.1:0", host: "127.0.0.1", port: 0, allowRemote: false, running: true, connectedClients: 0 }),
          getAuthToken: () => "tok",
          registerRoute(r: WebPluginRoute) {
            routes.set(`${r.method} ${r.pluginId}/${r.subpath}`, r);
            return () => { routes.delete(`${r.method} ${r.pluginId}/${r.subpath}`); };
          }
        });
        ctx.on("updater:progress", (ev: { status?: string; percent?: number; steps?: Array<{ id: string; status: string }> }) => {
          progressEvents.push(ev);
        });
      }
    };
    const emptyDir = await mkdtemp(join(tmpdir(), "lincode-upd-src-"));
    const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await rt.startAll([
      { plugin: fakeWeb },
      { plugin: createUpdaterPlugin({ productName: "LinCode", currentVersion: "1.9.1", repo: "muanlin/LinCode", projectRoot: emptyDir }) }
    ]);
    try {
      const res = await routes.get("POST lincode-updater/update-full")!.handler({
        method: "POST",
        pathname: "/api/plugins/lincode-updater/update-full",
        query: new URLSearchParams(),
        body: {}
      });
      const body = res.body as { ok?: boolean; started?: boolean; state?: { job?: { status?: string; steps?: Array<{ id: string }> } } };
      assert.equal(body.ok, true);
      assert.equal(body.started, true);
      assert.ok(Array.isArray(body.state?.job?.steps) && body.state.job.steps.length === 5);

      await new Promise((r) => setTimeout(r, 20));
      assert.ok(progressEvents.length >= 1);
      assert.ok(progressEvents.some((e) => Array.isArray(e.steps) && e.steps.length === 5));
    } finally {
      await rt.shutdown();
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  await t.test("detectInstallMode 支持 sea/npm/git/source 且 git 模式在 status 中返回 canInstall=true", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-mode-"));
    try {
      assert.equal(detectInstallMode(dir, true), "sea");
      assert.equal(detectInstallMode(join(dir, "node_modules", "lincode"), false), "npm");
      assert.equal(detectInstallMode(dir, false), "source");
      await mkdir(join(dir, ".git"), { recursive: true });
      assert.equal(detectInstallMode(dir, false), "git");

      const routes = new Map<string, WebPluginRoute>();
      const fakeWeb = {
        id: "fake-web-git",
        version: "1.0.0",
        apiVersion: PLUGIN_API_VERSION,
        provides: [WebServerServiceKey],
        activate(ctx: import("../../src/contracts/plugin.ts").PluginContext) {
          ctx.provide(WebServerServiceKey, {
            getInfo: () => ({ url: "http://127.0.0.1:0", host: "127.0.0.1", port: 0, allowRemote: false, running: true, connectedClients: 0 }),
            getAuthToken: () => "tok",
            registerRoute(r: WebPluginRoute) {
              routes.set(`${r.method} ${r.pluginId}/${r.subpath}`, r);
              return () => { routes.delete(`${r.method} ${r.pluginId}/${r.subpath}`); };
            }
          });
        }
      };
      const rt = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
      await rt.startAll([
        { plugin: fakeWeb },
        { plugin: createUpdaterPlugin({ productName: "LinCode", currentVersion: "1.9.1", repo: "muanlin/LinCode", projectRoot: dir }) }
      ]);
      try {
        const res = await routes.get("GET lincode-updater/status")!.handler({
          method: "GET",
          pathname: "/api/plugins/lincode-updater/status",
          query: new URLSearchParams(),
          body: undefined
        });
        const body = res.body as { installMode?: string; product?: { canInstall?: boolean } };
        assert.equal(body.installMode, "git");
        assert.equal(body.product?.canInstall, true);
      } finally {
        await rt.shutdown();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("runUpdate 在 git 模式下拒绝脏工作区并支持干净快进更新", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-upd-git-"));
    const bareDir = join(dir, "remote.git");
    const cloneA = join(dir, "clone-a");
    const cloneB = join(dir, "clone-b");
    const git = (cwd: string, args: string[]) =>
      execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      });

    try {
      git(dir, ["init", "--bare", bareDir]);
      git(dir, ["clone", bareDir, cloneA]);
      await writeFile(join(cloneA, "README.md"), "v1\n", "utf-8");
      git(cloneA, ["add", "README.md"]);
      git(cloneA, ["commit", "-m", "init"]);
      git(cloneA, ["push", "-u", "origin", "HEAD"]);

      git(dir, ["clone", bareDir, cloneB]);
      await writeFile(join(cloneA, "README.md"), "v2\n", "utf-8");
      git(cloneA, ["add", "README.md"]);
      git(cloneA, ["commit", "-m", "v2"]);
      git(cloneA, ["push"]);

      // 脏工作区应被安全拒绝
      await writeFile(join(cloneB, "dirty.txt"), "wip\n", "utf-8");
      const dirtyRes = await runUpdate({ projectRoot: cloneB });
      assert.equal(dirtyRes.ok, false);
      assert.equal(dirtyRes.updated, false);
      assert.equal(dirtyRes.installMode, "git");
      assert.match(dirtyRes.message, /未提交改动/);
      await rm(join(cloneB, "dirty.txt"), { force: true });

      // 干净工作区应成功快进并上报进度步骤
      const steps: string[] = [];
      const okRes = await runUpdate({
        projectRoot: cloneB,
        onProgress: (ev) => steps.push(ev.stepId)
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.updated, true);
      assert.equal(okRes.installMode, "git");
      assert.equal((await readFile(join(cloneB, "README.md"), "utf-8")).trim(), "v2");
      for (const expected of ["check", "download", "verify", "install", "restart"]) {
        assert.ok(steps.includes(expected), `缺少进度步骤: ${expected}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
