/**
 * LinCode - 单元测试：Node.js 运行时版本前置检查与工作区首次信任确认
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  isSupportedNodeVersion,
  MIN_NODE_MAJOR,
  formatUnsupportedNodeMessage
} from "../../src/diagnostics/node-version.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import { PluginManagerKey } from "../../src/contracts/services.ts";
import { parseBootstrapCliArgs } from "../../src/config/cli-args.ts";
import {
  isWorkspaceTrusted,
  normalizeWorkspaceKey,
  promptForWorkspaceTrust,
  resolveWorkspaceTrust,
  trustWorkspace
} from "../../src/config/workspace-trust.ts";

const localPluginSource = `
  export default { id: "trust-probe", version: "1.0.0", apiVersion: "1.0",
    activate() {} };
`;

test("Node.js 版本前置检查", async (t) => {
  await t.test("版本下限来自 package.json engines.node，判定与提示文案一致", () => {
    const engines = (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")) as { engines?: { node?: string } }).engines?.node ?? "";
    assert.equal(MIN_NODE_MAJOR, Number.parseInt(/>=\s*(\d+)/.exec(engines)?.[1] ?? "0", 10));
    assert.equal(isSupportedNodeVersion(`${MIN_NODE_MAJOR}.0.0`), true);
    assert.equal(isSupportedNodeVersion(`${MIN_NODE_MAJOR + 3}.1.4`), true);
    assert.equal(isSupportedNodeVersion(`${MIN_NODE_MAJOR - 1}.23.2`), false);
    assert.equal(isSupportedNodeVersion("v22.1.0"), isSupportedNodeVersion("22.1.0"));
    assert.match(formatUnsupportedNodeMessage("22.23.2"), /需要 Node\.js >= \d+\.0\.0，当前为 v22\.23\.2/);
    assert.match(formatUnsupportedNodeMessage("22.23.2"), /--doctor/);
  });

  await t.test("当前运行时满足要求，startFromAppConfig 可正常启动", async () => {
    const runtime = await startFromAppConfig({ plugins: [] }, { rootDir: await mkdtemp(join(tmpdir(), "lincode-node-")) });
    await runtime.shutdown();
  });
});

test("工作区首次信任确认", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "lincode-trust-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const storePath = join(parent, "user-home", "trusted-workspaces.json");
  const workspaceDir = join(parent, "workspace");
  await mkdir(join(workspaceDir, ".lincode", "plugins"), { recursive: true });
  await writeFile(join(workspaceDir, ".lincode", "plugins", "local.ts"), localPluginSource);
  const items = [".lincode/plugins/local.ts"];

  await t.test("默认未信任；确认后记录在用户目录并可跨启动复用", async () => {
    assert.equal(isWorkspaceTrusted(workspaceDir, storePath), false);
    const prompts: string[][] = [];
    const first = await resolveWorkspaceTrust({
      workspaceDir,
      mode: "prompt",
      items,
      interactive: true,
      storePath,
      prompt: async (request) => {
        prompts.push([...request.items]);
        return true;
      }
    });
    assert.equal(first.trusted, true);
    assert.equal(first.prompted, true);
    assert.deepEqual(prompts, [items]);
    assert.equal(isWorkspaceTrusted(workspaceDir, storePath), true);

    const store = JSON.parse(await readFile(storePath, "utf-8")) as { version: number; workspaces: Record<string, string> };
    assert.equal(store.version, 1);
    assert.deepEqual(Object.keys(store.workspaces), [normalizeWorkspaceKey(workspaceDir)]);
    assert.equal(typeof Object.values(store.workspaces)[0], "string");
  });

  await t.test("无本地内容、显式信任、非交互场景均不弹出确认", async () => {
    const neverPrompt = async (): Promise<boolean> => {
      throw new Error("不应弹出确认");
    };
    assert.deepEqual(
      await resolveWorkspaceTrust({ workspaceDir, mode: "prompt", items: [], interactive: true, storePath: join(parent, "a.json"), prompt: neverPrompt }),
      { trusted: true, prompted: false }
    );
    assert.deepEqual(
      await resolveWorkspaceTrust({ workspaceDir, mode: "trust", items, interactive: false, storePath: join(parent, "b.json"), prompt: neverPrompt }),
      { trusted: true, prompted: false }
    );
    const untrusted = await resolveWorkspaceTrust({ workspaceDir, mode: "never", items, interactive: true, storePath: join(parent, "c.json"), prompt: neverPrompt });
    assert.equal(untrusted.trusted, false);
    assert.equal(untrusted.prompted, false);
    assert.deepEqual(untrusted.items, items);
    const headless = await resolveWorkspaceTrust({ workspaceDir, mode: "prompt", items, interactive: false, storePath: join(parent, "d.json"), prompt: neverPrompt });
    assert.equal(headless.trusted, false);
    assert.equal(headless.prompted, false);
  });

  await t.test("用户拒绝时不记录信任；记录文件损坏时按未信任处理", async () => {
    const refused = await resolveWorkspaceTrust({
      workspaceDir,
      mode: "prompt",
      items,
      interactive: true,
      storePath: join(parent, "refused.json"),
      prompt: async () => false
    });
    assert.equal(refused.trusted, false);
    assert.equal(isWorkspaceTrusted(workspaceDir, join(parent, "refused.json")), false);

    const corruptPath = join(parent, "corrupt.json");
    await writeFile(corruptPath, "{not json", "utf-8");
    assert.equal(isWorkspaceTrusted(workspaceDir, corruptPath), false);
    assert.equal(trustWorkspace(workspaceDir, corruptPath), true);
    assert.equal(isWorkspaceTrusted(workspaceDir, corruptPath), true);
  });

  await t.test("终端确认：仅 y / yes / 是 视为同意，输入流结束或拒绝均按未信任处理", async () => {
    for (const [input, expected] of [["y\n", true], ["YES\n", true], ["是\n", true], ["n\n", false], ["\n", false], ["", false]] as const) {
      const source = new PassThrough();
      const sink = new PassThrough();
      const answer = promptForWorkspaceTrust({ workspaceDir, items, input: source, output: sink });
      source.end(input);
      assert.equal(await answer, expected, `输入 ${JSON.stringify(input)}`);
      assert.match(sink.read()?.toString() ?? "", /本地插件会在启动时以你的账号权限直接执行/);
    }
  });

  await t.test("未信任的工作区不加载本地插件，信任后才挂载", async () => {
    const appConfig = { plugins: [{ id: "plugin-manager" }] };
    const untrustedRuntime = await startFromAppConfig(appConfig, {
      rootDir: workspaceDir,
      workspaceTrusted: false,
      persistPluginState: false
    });
    try {
      assert.equal(untrustedRuntime.getService(PluginManagerKey).getPlugin("trust-probe"), undefined);
    } finally {
      await untrustedRuntime.shutdown();
    }

    const trustedRuntime = await startFromAppConfig(appConfig, {
      rootDir: workspaceDir,
      workspaceTrusted: true,
      persistPluginState: false
    });
    try {
      assert.ok(trustedRuntime.getService(PluginManagerKey).getPlugin("trust-probe"));
    } finally {
      await trustedRuntime.shutdown();
    }
  });

  await t.test("CLI 参数：--trust-workspace / --no-trust-workspace 互斥并可被解析", () => {
    assert.equal(parseBootstrapCliArgs([]).trustWorkspace, false);
    assert.equal(parseBootstrapCliArgs(["--trust-workspace"]).trustWorkspace, true);
    assert.equal(parseBootstrapCliArgs(["--no-trust-workspace"]).noTrustWorkspace, true);
    assert.throws(() => parseBootstrapCliArgs(["--trust-workspace", "--no-trust-workspace"]), /不能同时使用/);
  });
});
