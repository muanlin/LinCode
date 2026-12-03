import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { SandboxServiceKey, ToolRegistryKey } from "../../src/contracts/services.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { createDockerSandboxPlugin, buildDockerRunArgs } from "../../src/plugins/sandbox-docker.ts";
import { createLocalSandboxPlugin } from "../../src/plugins/sandbox-local.ts";
import { createShellToolPlugin } from "../../src/plugins/tool-shell.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import {
  createLocalSandboxService,
  sanitizeSandboxEnv,
  truncateUtf8,
  type SpawnSandboxOptions
} from "../../src/tools/sandbox-local.ts";

test("P13-1: sanitizeSandboxEnv 会剥离宿主机密钥仅保留白名单变量", () => {
  const clean = sanitizeSandboxEnv(
    {
      PATH: "/usr/bin",
      DEEPSEEK_API_KEY: "sk-secret",
      XFYUN_API_KEY: "xf-secret",
      CUSTOM_TOKEN: "tok-123",
      CUSTOM_ALLOWED: "ok"
    },
    ["CUSTOM_ALLOWED"],
    { INJECTED_VAR: "hello" },
    "local"
  );

  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.CUSTOM_ALLOWED, "ok");
  assert.equal(clean.INJECTED_VAR, "hello");
  assert.equal(clean.LINCODE_SANDBOX, "local");
  assert.equal(clean.DEEPSEEK_API_KEY, undefined);
  assert.equal(clean.XFYUN_API_KEY, undefined);
  assert.equal(clean.CUSTOM_TOKEN, undefined);
});

test("P13-1: truncateUtf8 在多字节边界安全截断", () => {
  const sample = "你好世界abc";
  const res = truncateUtf8(sample, 7);
  assert.equal(res.truncated, true);
  assert.ok(!res.text.includes("\uFFFD"));
});

test("P13-1: L1 本地沙箱支持环境变量隔离、路径越界拦截、超时与取消", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lincode-sandbox-local-"));
  const subDir = path.join(rootDir, "sub");
  mkdirSync(subDir);
  const prevSecret = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "host-should-not-leak";

  try {
    const sandbox = createLocalSandboxService({ rootDir });
    assert.equal(sandbox.getInfo().kind, "local");

    const ok = await sandbox.execute({
      command: `node -e "console.log(process.env.LINCODE_SANDBOX + '|' + (process.env.DEEPSEEK_API_KEY ?? 'NONE'))"`,
      cwd: subDir,
      timeoutMs: 5_000,
      maxOutputBytes: 4096
    });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.sandboxKind, "local");
    assert.equal(ok.stdout.trim(), "local|NONE");

    await assert.rejects(
      () =>
        sandbox.execute({
          command: "echo nope",
          cwd: "..",
          timeoutMs: 3_000,
          maxOutputBytes: 4096
        }),
      /权限拒绝/
    );

    await assert.rejects(
      () =>
        sandbox.execute({
          command: `node -e "setTimeout(() => {}, 3000)"`,
          cwd: rootDir,
          timeoutMs: 80,
          maxOutputBytes: 4096
        }),
      /超时/
    );

    const ac = new AbortController();
    const pending = sandbox.execute(
      {
        command: `node -e "setTimeout(() => {}, 3000)"`,
        cwd: rootDir,
        timeoutMs: 5_000,
        maxOutputBytes: 4096
      },
      ac.signal
    );
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(() => pending, /取消/);
  } finally {
    if (prevSecret === undefined) {
      delete process.env.DEEPSEEK_API_KEY;
    } else {
      process.env.DEEPSEEK_API_KEY = prevSecret;
    }
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("P13-1: buildDockerRunArgs 与 sandbox-docker 插件构造安全的容器运行参数", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lincode-sandbox-docker-"));
  const subDir = path.join(rootDir, "pkg", "app");
  mkdirSync(subDir, { recursive: true });

  try {
    const args = buildDockerRunArgs({
      hostRootDir: rootDir,
      hostCwd: subDir,
      command: "npm test && echo ok",
      image: "node:22-alpine",
      networkEnabled: false,
      memoryLimit: "512m",
      cpuLimit: "1",
      readOnlyRoot: true,
      env: { FOO: "bar" }
    });

    assert.deepEqual(args.slice(0, 12), [
      "run",
      "--rm",
      "--init",
      "--pids-limit",
      "128",
      "--cap-drop=ALL",
      "--network",
      "none",
      "--memory",
      "512m",
      "--cpus",
      "1"
    ]);
    assert.ok(args.includes("--read-only"));
    assert.ok(args.includes("FOO=bar"));
    assert.ok(args.includes("LINCODE_SANDBOX=container"));
    const wIdx = args.indexOf("-w");
    assert.equal(args[wIdx + 1], "/workspace/pkg/app");
    assert.deepEqual(args.slice(-3), ["sh", "-c", "npm test && echo ok"]);

    let capturedShell: boolean | undefined;
    let capturedArgs: readonly string[] | undefined;

    const runtime = new PluginRuntime();
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin(), config: {} },
      { plugin: createToolsPlugin(), config: {} },
      {
        plugin: createDockerSandboxPlugin(),
        config: {
          rootDir,
          image: "node:22-alpine",
          networkEnabled: false,
          commandRunner: async (opts: SpawnSandboxOptions) => {
            capturedShell = opts.shell;
            capturedArgs = opts.args;
            return {
              exitCode: 0,
              stdout: "from-docker",
              stderr: "",
              truncated: false,
              sandboxKind: "container"
            };
          }
        }
      },
      { plugin: createShellToolPlugin(), config: { rootDir } }
    ]);

    try {
      const registry = runtime.getService(ToolRegistryKey);
      const sandbox = runtime.getService(SandboxServiceKey);
      assert.equal(sandbox.getInfo().kind, "container");

      const runTool = registry.get("run_command");
      assert.ok(runTool);
      const raw = await runTool.execute({ command: "echo hi", cwd: "pkg/app" });
      const parsed = JSON.parse(raw) as { exitCode: number; stdout: string; sandbox: string };
      assert.equal(parsed.exitCode, 0);
      assert.equal(parsed.stdout, "from-docker");
      assert.equal(parsed.sandbox, "container");
      assert.equal(capturedShell, false);
      assert.ok(capturedArgs?.includes("/workspace/pkg/app"));
    } finally {
      await runtime.shutdown();
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("P13-1: sandbox-local 插件与默认配置文件装配就绪", async () => {
  const rootDir = mkdtempSync(path.join(tmpdir(), "lincode-sandbox-cfg-"));
  try {
    const runtime = new PluginRuntime();
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build" } },
      { plugin: createModePolicyPlugin(), config: {} },
      { plugin: createToolsPlugin(), config: {} },
      { plugin: createLocalSandboxPlugin(), config: { rootDir } },
      { plugin: createShellToolPlugin(), config: { rootDir } }
    ]);

    try {
      const runTool = runtime.getService(ToolRegistryKey).get("run_command");
      assert.ok(runTool);
      const out = await runTool.execute({ command: `node -e "console.log('ok')"` });
      const parsed = JSON.parse(out) as { exitCode: number; stdout: string; sandbox: string };
      assert.equal(parsed.exitCode, 0);
      assert.equal(parsed.stdout.trim(), "ok");
      assert.equal(parsed.sandbox, "local");
    } finally {
      await runtime.shutdown();
    }

    for (const cfgFile of ["configs/build-tui.json", "configs/mock-tui.json", "configs/xfyun-tui.json"]) {
      const json = JSON.parse(readFileSync(path.resolve(cfgFile), "utf8")) as {
        plugins: Array<{ id: string }>;
      };
      assert.ok(
        json.plugins.some((p) => p.id === "sandbox-local"),
        `${cfgFile} 应默认启用 sandbox-local`
      );
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
