/**
 * LinCode - policy-mode 对 apply_patch 安全治理回归测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import { ApprovalPortKey, PolicyServiceKey, type ApprovalRequest } from "../../src/contracts/services.ts";
import { createModeManagerPlugin } from "../../src/plugins/mode-manager.ts";
import { createModePolicyPlugin } from "../../src/plugins/policy-mode.ts";

test("policy-mode 治理 apply_patch：保护目录、权限规则、先读后改与审批 Diff 预览", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-policy-patch-"));
  const capturedRequests: ApprovalRequest[] = [];
  try {
    await writeFile(join(dir, "existing.ts"), "export const a = 1;\n", "utf-8");
    const runtime = new PluginRuntime(() => ({ info: () => {}, warn: () => {}, error: () => {} }));
    await runtime.startAll([
      { plugin: createModeManagerPlugin(), config: { defaultMode: "build", defaultPermission: "ask" } },
      {
        plugin: {
          id: "mock-approval",
          version: "1.0.0",
          apiVersion: PLUGIN_API_VERSION,
          provides: [ApprovalPortKey],
          activate(ctx) {
            ctx.provide(ApprovalPortKey, {
              async requestApproval(req) {
                capturedRequests.push(req);
                return true;
              }
            });
          }
        }
      },
      {
        plugin: createModePolicyPlugin(),
        config: {
          rootDir: dir,
          protectedSourceDirs: ["protected"],
          permissionRules: [{ tool: "apply_patch", effect: "deny", path: "secret/**" }]
        }
      }
    ]);

    try {
      const policy = runtime.getService(PolicyServiceKey);

      const protectedPatch = [
        "*** Begin Patch",
        "*** Add File: protected/blocked.ts",
        "+x",
        "*** End Patch"
      ].join("\n");
      assert.equal((await policy.evaluate("apply_patch", { patch: protectedPatch })).decision, "deny");

      const rulePatch = [
        "*** Begin Patch",
        "*** Add File: secret/key.ts",
        "+x",
        "*** End Patch"
      ].join("\n");
      assert.equal((await policy.evaluate("apply_patch", { patch: rulePatch })).decision, "deny");

      const unreadUpdatePatch = [
        "*** Begin Patch",
        "*** Update File: existing.ts",
        "-export const a = 1;",
        "+export const a = 2;",
        "*** End Patch"
      ].join("\n");
      const unreadRes = await policy.evaluate("apply_patch", { patch: unreadUpdatePatch });
      assert.equal(unreadRes.decision, "deny");
      assert.match(unreadRes.reason ?? "", /read_file|先读取|尚未读取/);

      const addNewPatch = [
        "*** Begin Patch",
        "*** Add File: fresh.ts",
        "+export const ok = true;",
        "*** End Patch"
      ].join("\n");
      const addRes = await policy.evaluate("apply_patch", { patch: addNewPatch });
      assert.equal(addRes.decision, "allow");
      assert.ok(capturedRequests.at(-1)?.diffLines?.some((l) => l.includes("fresh.ts")));
    } finally {
      await runtime.shutdown();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
