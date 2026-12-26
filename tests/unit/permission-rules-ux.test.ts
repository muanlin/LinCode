import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  PolicyServiceKey,
  type ApprovalDecision,
  type ApprovalUiEvent,
  type PermissionRuleProposal
} from "../../src/contracts/services.ts";
import { createTuiApprovalPlugin } from "../../src/plugins/approval-tui.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  matchesLearnedAllowRule,
  PROPOSED_PERMISSIONS_FILENAME,
  proposePermissionRule
} from "../../src/tools/permission-rules.ts";
import { WebApprovalBridge, type PendingApprovalView } from "../../src/web/approval-bridge.ts";

describe("M3 细粒度审批 UX：按前缀/路径一键记住规则", () => {
  it("proposePermissionRule 生成最小范围建议并拒绝危险/链式/外壳命令", () => {
    assert.deepEqual(
      proposePermissionRule({ toolName: "run_command", args: { command: "npm test -- foo" } }),
      { label: "允许命令前缀 'npm test'", tool: "run_command", command: "npm test" }
    );
    assert.equal(
      proposePermissionRule({ toolName: "run_command", args: { command: "npm test && rm -rf ." } }),
      undefined
    );
    assert.equal(
      proposePermissionRule({ toolName: "run_command", args: { command: "bash -c 'ls'" } }),
      undefined
    );
    assert.equal(
      proposePermissionRule({ toolName: "run_command", args: { command: "rm -f a.txt" } }),
      undefined
    );
    assert.equal(
      proposePermissionRule({ toolName: "run_command", args: { command: "sudo ls" } }),
      undefined
    );
    assert.equal(
      proposePermissionRule({
        toolName: "run_command",
        args: { command: "npm test" },
        requireExplicitConfirm: true
      }),
      undefined
    );
    assert.deepEqual(
      proposePermissionRule({ toolName: "edit_file", args: { path: "src/a/b.ts" } }),
      { label: "允许 edit_file 写入 'src/a/**'", tool: "edit_file", path: "src/a/**" }
    );
    assert.deepEqual(
      proposePermissionRule({ toolName: "web_fetch", args: { url: "https://docs.example.com/guide" } }),
      { label: "允许抓取站点 'https://docs.example.com'", tool: "web_fetch", url: "https://docs.example.com/" }
    );
  });

  it("matchesLearnedAllowRule 严格按词边界匹配并拦截命令元字符", () => {
    const rule: PermissionRuleProposal = {
      label: "允许命令前缀 'npm test'",
      tool: "run_command",
      command: "npm test"
    };
    assert.equal(matchesLearnedAllowRule(rule, "run_command", { command: "npm test" }), true);
    assert.equal(matchesLearnedAllowRule(rule, "run_command", { command: "npm test -- a" }), true);
    assert.equal(matchesLearnedAllowRule(rule, "run_command", { command: "npm test2" }), false);
    assert.equal(matchesLearnedAllowRule(rule, "run_command", { command: "npm test && echo hi" }), false);
  });

  it("policy-mode 支持会话级与项目级规则学习，且 deny 规则与硬确认仍优先", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-m3-perm-"));
    try {
      let promptCount = 0;
      let nextDecision: ApprovalDecision = { approved: true, scope: "session" };
      const start = async () => {
        const runtime = new PluginRuntime(() => ({ info() {}, warn() {}, error() {} }));
        await runtime.startAll([
          { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
          { plugin: createTuiApprovalPlugin() },
          {
            plugin: {
              id: "mock-ui",
              version: "1.0.0",
              apiVersion: PLUGIN_API_VERSION,
              activate(ctx) {
                ctx.on<ApprovalUiEvent>("ui:approval:request", (ev) => {
                  promptCount += 1;
                  if (ev.respondDecision) {
                    ev.respondDecision(nextDecision);
                  } else {
                    ev.respond(nextDecision.approved);
                  }
                });
              }
            }
          },
          {
            plugin: createModePolicyPlugin(),
            config: {
              rootDir,
              permissionRules: [{ tool: "run_command", command: "npm test -- forbidden", effect: "deny" }]
            }
          }
        ]);
        return runtime;
      };

      // 1. 会话级记住 npm test
      const rt1 = await start();
      try {
        const policy = rt1.getService(PolicyServiceKey);
        assert.equal((await policy.evaluate("run_command", { command: "npm test" })).decision, "allow");
        assert.equal(promptCount, 1);

        // 同会话自动放行
        assert.equal((await policy.evaluate("run_command", { command: "npm test -- unit" })).decision, "allow");
        assert.equal(promptCount, 1);

        // 含链式符仍需审批
        nextDecision = { approved: false, scope: "once" };
        assert.equal((await policy.evaluate("run_command", { command: "npm test && echo x" })).decision, "deny");
        assert.equal(promptCount, 2);

        // 其他子命令仍需审批
        assert.equal((await policy.evaluate("run_command", { command: "npm publish" })).decision, "deny");
        assert.equal(promptCount, 3);

        // deny 规则仍优先于学到的 allow 规则
        assert.equal((await policy.evaluate("run_command", { command: "npm test -- forbidden" })).decision, "deny");

        // 2. 项目级记住并持久化
        nextDecision = { approved: true, scope: "project" };
        assert.equal((await policy.evaluate("run_command", { command: "git status" })).decision, "allow");
        assert.equal(promptCount, 4);
        const saved = JSON.parse(
          await readFile(join(rootDir, ".lincode", PROPOSED_PERMISSIONS_FILENAME), "utf-8")
        ) as { version: number; allowRules: PermissionRuleProposal[] };
        assert.equal(saved.version, 1);
        assert.ok(saved.allowRules.some((r) => r.command === "git status"));
      } finally {
        await rt1.shutdown();
      }

      // 3. 重启后项目级规则生效
      promptCount = 0;
      const rt2 = await start();
      try {
        const policy = rt2.getService(PolicyServiceKey);
        assert.equal((await policy.evaluate("run_command", { command: "git status -s" })).decision, "allow");
        assert.equal(promptCount, 0);
      } finally {
        await rt2.shutdown();
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("WebApprovalBridge 透传 suggestedRule 并通过 respondDecision 回传 project scope", async () => {
    const pending: PendingApprovalView[] = [];
    const bridge = new WebApprovalBridge({
      timeoutMs: 5_000,
      onPending: (item) => pending.push(item),
      onResolved: () => {}
    });
    const decisions: ApprovalDecision[] = [];
    const suggestedRule: PermissionRuleProposal = {
      label: "允许命令前缀 'npm test'",
      tool: "run_command",
      command: "npm test"
    };
    const ev: ApprovalUiEvent = {
      request: {
        toolName: "run_command",
        targetScope: "npm test",
        summary: "执行 npm test",
        argsHash: "h1",
        suggestedRule
      },
      respond: (approved) => decisions.push({ approved }),
      respondDecision: (d) => decisions.push(d)
    };
    const p = bridge.handleApprovalEvent(ev);
    assert.deepEqual(pending[0]?.suggestedRule, suggestedRule);
    assert.equal(bridge.resolve(pending[0]!.approvalId, true, "project"), true);
    await p;
    assert.deepEqual(decisions, [{ approved: true, scope: "project" }]);
    bridge.dispose();
  });
});
