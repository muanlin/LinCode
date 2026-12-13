/**
 * LinCode - 单元测试：auto-safe 档位的命令自动放行白名单
 */

import test from "node:test";
import assert from "node:assert/strict";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  ApprovalPortKey,
  CommandRegistryKey,
  PolicyServiceKey,
  type SlashCommandIo
} from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../../src/contracts/plugin.ts";
import { createCommandsPlugin } from "../../src/plugins/commands.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin, isSafeAutoCommand } from "../../src/plugins/policy-mode.ts";

test("auto-safe 自动放行白名单仅覆盖无副作用的只读命令", async (t) => {
  await t.test("查询类 git 命令自动放行", () => {
    for (const command of [
      "git status",
      "git status --short",
      "git diff",
      "git diff --stat HEAD~1",
      "git log -5 --oneline",
      "git show HEAD",
      "git rev-parse --abbrev-ref HEAD",
      "git branch",
      "git branch -a -v",
      "git branch --list feat-*",
      "git branch --show-current"
    ]) {
      assert.equal(isSafeAutoCommand(command), true, command);
    }
  });

  await t.test("改动仓库或写入文件的 git 用法不在自动放行范围", () => {
    for (const command of [
      "git branch -D main",
      "git branch -d feat",
      "git branch -m new-name",
      "git branch feature-x",
      "git branch feature-x --list",
      "git branch -D main --list",
      "git log --output=../../notes.txt",
      "git diff --output=out.txt",
      "git show -o out.txt",
      "git commit -m x",
      "git push",
      "git clean -fd",
      "git checkout other",
      "git fetch",
      "git -c core.pager=cat log"
    ]) {
      assert.equal(isSafeAutoCommand(command), false, command);
    }
  });

  await t.test("测试与只读命令自动放行；任意脚本执行仍需确认", () => {
    for (const command of [
      "npm test",
      "npm run test",
      "npm.cmd run typecheck",
      "npm typecheck",
      "pnpm test",
      "yarn typecheck",
      "node --test",
      "node --test tests/unit/a.test.ts",
      "ls",
      "dir",
      "pwd",
      "whoami"
    ]) {
      assert.equal(isSafeAutoCommand(command), true, command);
    }
    for (const command of [
      "npm run build",
      "npm run test:coverage",
      "npm publish",
      "node custom.js",
      "node --test; rm -rf x",
      "ls $(pwd)",
      "ls | xargs rm",
      "rm -rf .",
      "npm.cmd run test && npm publish"
    ]) {
      assert.equal(isSafeAutoCommand(command), false, command);
    }
  });

  await t.test("在策略层生效：git branch -D 在 auto-safe 下需要审批，git branch 直接放行", async () => {
    let approvalCalls = 0;
    const mockApproval: PluginDefinition = {
      id: "test-safe-approval",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION,
      provides: [ApprovalPortKey],
      activate(ctx) {
        ctx.provide(ApprovalPortKey, {
          async requestApproval() {
            approvalCalls += 1;
            return false;
          }
        });
      }
    };
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createCommandsPlugin() },
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
      { plugin: mockApproval },
      { plugin: createModePolicyPlugin() }
    ]);
    t.after(() => runtime.shutdown());

    const policy = runtime.getService(PolicyServiceKey);
    const io: SlashCommandIo = { info: () => {}, warn: () => {}, error: () => {}, raw: () => {} };
    assert.equal(await runtime.getService(CommandRegistryKey).execute("/perm auto-safe", process.cwd(), io), true);

    assert.equal((await policy.evaluate("run_command", { command: "git branch" })).decision, "allow");
    assert.equal((await policy.evaluate("run_command", { command: "git branch -D main" })).decision, "deny");
    assert.equal(approvalCalls, 1);
    assert.equal((await policy.evaluate("run_command", { command: "git log --output=../x.txt" })).decision, "deny");
    assert.equal(approvalCalls, 2);
  });
});
