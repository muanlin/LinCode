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
  assert.equal(versionMod.PACKAGE_VERSION, pkg.version);
  assert.equal(versionMod.APP_VERSION, versionMod.resolveAppVersion());
  assert.ok(
    versionMod.APP_VERSION === pkg.version || versionMod.APP_VERSION.startsWith(`${pkg.version}-`)
  );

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

test("打包产物自洽性：真实 npm pack 解包（不含 src/bin）后 lincode/sdk 与 CLI bin 可独立运行", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "lincode-tarball-e2e-"));
  const packDir = join(scratch, "pack");
  const consumerDir = join(scratch, "consumer");
  mkdirSync(packDir, { recursive: true });
  mkdirSync(join(consumerDir, "node_modules", "lincode"), { recursive: true });

  try {
    const packRes =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/c", "npm.cmd", "pack", "--pack-destination", packDir], {
            cwd: ROOT_DIR,
            encoding: "utf-8"
          })
        : spawnSync("npm", ["pack", "--pack-destination", packDir], {
            cwd: ROOT_DIR,
            encoding: "utf-8"
          });
    assert.equal(packRes.status, 0, `npm pack 失败: ${packRes.stderr}`);

    const tgzName = packRes.stdout
      .trim()
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.endsWith(".tgz"))
      .at(-1);
    assert.ok(tgzName, `未找到 npm pack 输出的 .tgz 文件名: ${packRes.stdout}`);

    const extractRes = spawnSync(
      "tar",
      ["-xzf", join(packDir, tgzName), "--strip-components=1", "-C", join(consumerDir, "node_modules", "lincode")],
      { encoding: "utf-8" }
    );
    assert.equal(extractRes.status, 0, `tar 解包失败: ${extractRes.stderr}`);

    // 确认打包产物不含 src/ 与 bin/，且 bin 与 exports 全部指向 dist/
    const unpackedPkgDir = join(consumerDir, "node_modules", "lincode");
    assert.equal(existsSync(join(unpackedPkgDir, "src")), false);
    assert.equal(existsSync(join(unpackedPkgDir, "bin")), false);
    assert.equal(existsSync(join(unpackedPkgDir, "dist/src/sdk.js")), true);
    assert.equal(existsSync(join(unpackedPkgDir, "dist/src/sdk.d.ts")), true);
    assert.equal(existsSync(join(unpackedPkgDir, "dist/bin/lincode.js")), true);

    // 验证解包后的 CLI 二进制可独立执行 --version
    const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, "package.json"), "utf-8")) as {
      version: string;
    };
    const binRes = spawnSync(
      process.execPath,
      [join(unpackedPkgDir, "dist/bin/lincode.js"), "--version"],
      { cwd: consumerDir, encoding: "utf-8" }
    );
    assert.equal(binRes.status, 0, `dist/bin/lincode.js --version 失败: ${binRes.stderr}`);
    assert.match(binRes.stdout.trim(), new RegExp(`LinCode v${pkg.version.replace(/\./g, "\\.")}`));

    // 验证外部插件包在仅安装解包 tarball 的环境中能解析 import ... from "lincode/sdk"
    const helloDest = join(consumerDir, "node_modules", "lincode-plugin-hello");
    cpSync(resolve(ROOT_DIR, "examples", "lincode-plugin-hello"), helloDest, { recursive: true });
    const importCheck = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const mod = await import(${JSON.stringify(pathToFileURL(join(helloDest, "index.mjs")).href)}); const def = mod.default(); console.log(def.id + ":" + def.apiVersion);`
      ],
      { cwd: consumerDir, encoding: "utf-8" }
    );
    assert.equal(importCheck.status, 0, `外部插件导入解包版 lincode/sdk 失败: ${importCheck.stderr}`);
    assert.equal(importCheck.stdout.trim(), "hello-npm:1.0");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
