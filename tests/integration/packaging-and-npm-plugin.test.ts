import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { CommandRegistryKey, ToolExecutorKey } from "../../src/contracts/services.ts";

const ROOT_DIR = process.cwd();

test("打包分发：build 脚本生成 dist/ 产物、版本解析正常且 npm pack --dry-run 通过", async () => {
  const buildResult = spawnSync(process.execPath, [resolve(ROOT_DIR, "scripts/build.mjs")], {
    cwd: ROOT_DIR,
    encoding: "utf-8"
  });
  assert.equal(buildResult.status, 0, `build 失败: ${buildResult.stderr}`);

  assert.equal(existsSync(resolve(ROOT_DIR, "dist/src/sdk.js")), true);
  assert.equal(existsSync(resolve(ROOT_DIR, "dist/src/sdk.d.ts")), true);
  assert.equal(existsSync(resolve(ROOT_DIR, "dist/bin/lincode.js")), true);
  assert.equal(existsSync(resolve(ROOT_DIR, "dist/src/web/public/index.html")), true);

  const versionMod = await import(pathToFileURL(resolve(ROOT_DIR, "dist/src/version.js")).href);
  const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, "package.json"), "utf-8")) as {
    version: string;
  };
  assert.equal(versionMod.APP_VERSION, pkg.version);

  const packResult =
    process.platform === "win32"
      ? spawnSync("cmd.exe", ["/c", "npm.cmd", "pack", "--dry-run"], {
          cwd: ROOT_DIR,
          encoding: "utf-8"
        })
      : spawnSync("npm", ["pack", "--dry-run"], {
          cwd: ROOT_DIR,
          encoding: "utf-8"
        });
  assert.equal(packResult.status, 0, `npm pack --dry-run 失败: ${packResult.stderr}`);
});

test("独立 npm 插件：examples/lincode-plugin-hello 安装到 node_modules 后可端到端加载执行", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "lincode-npm-plugin-e2e-"));
  try {
    const pkgDest = join(workspace, "node_modules", "lincode-plugin-hello");
    mkdirSync(join(workspace, "node_modules"), { recursive: true });
    symlinkSync(ROOT_DIR, join(workspace, "node_modules", "lincode"), "junction");
    cpSync(resolve(ROOT_DIR, "examples", "lincode-plugin-hello"), pkgDest, {
      recursive: true
    });

    const runtime = await startFromAppConfig(
      {
        registry: {
          allowedPackages: ["lincode-plugin-hello"],
          maxPermissionTier: "readonly"
        },
        plugins: [
          { id: "policy-readonly", config: { allowedTools: ["hello_npm_plugin"] } },
          { id: "tools", config: {} },
          { id: "commands", config: {} },
          {
            id: "hello-npm",
            packageName: "lincode-plugin-hello",
            config: { greeting: "你好，独立插件" }
          }
        ]
      },
      { includeCli: false, silentLogger: true, rootDir: workspace, persistPluginState: false }
    );

    try {
      const executor = runtime.getService(ToolExecutorKey);
      const result = await executor.execute({
        id: "call-hello-npm",
        name: "hello_npm_plugin",
        rawArguments: JSON.stringify({ name: "开发者" })
      });
      assert.equal(result.ok, true, result.output);
      assert.equal(result.output, "你好，独立插件 (开发者)");

      const commands = runtime.getService(CommandRegistryKey);
      assert.ok(commands.get("hello-npm"), "应注册 /hello-npm 斜杠命令");
    } finally {
      await runtime.shutdown();
    }

    // P23-1: 验证编译产物 dist/src/sdk.js 关键契约导出完整
    const distSdkMod = (await import(pathToFileURL(resolve(ROOT_DIR, "dist/src/sdk.js")).href)) as Record<
      string,
      unknown
    >;
    assert.equal(typeof distSdkMod["defineServiceKey"], "function");
    assert.equal(typeof distSdkMod["adaptDshPlugin"], "function");
    assert.ok(distSdkMod["HookServiceKey"]);
    assert.ok(distSdkMod["SubagentServiceKey"]);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
