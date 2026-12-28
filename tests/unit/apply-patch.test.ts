/**
 * LinCode - apply_patch 多文件统一补丁与上下文微折叠单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApplyPatchTool, extractPatchPaths } from "../../src/tools/apply-patch.ts";
import { extractMutatedPathsFromToolArgs } from "../../src/storage/turn-snapshot.ts";
import { microPruneOldToolOutputs } from "../../src/context/compaction.ts";
import type { ChatMessage } from "../../src/contracts/model.ts";

test("apply_patch 多文件补丁工具", async (t) => {
  await t.test("支持 Add / Update（缩进容错）/ Move / Delete 并被 turn-snapshot 提取用于 /undo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-patch-"));
    try {
      await writeFile(join(dir, "a.ts"), "export function greet() {\n  return 'hi';\n}\n", "utf-8");
      await writeFile(join(dir, "old.ts"), "export const x = 1;\n", "utf-8");
      await writeFile(join(dir, "del.ts"), "bye\n", "utf-8");

      const patch = [
        "*** Begin Patch",
        "*** Add File: sub/new.ts",
        "+export const created = true;",
        "*** Update File: a.ts",
        "@@ greet",
        " export function greet() {",
        "-return 'hi';",
        "+  return 'hello';",
        " }",
        "*** Update File: old.ts",
        "*** Move to: renamed.ts",
        "@@",
        "-export const x = 1;",
        "+export const x = 2;",
        "*** Delete File: del.ts",
        "*** End Patch"
      ].join("\n");

      assert.deepEqual(
        extractPatchPaths(patch),
        ["sub/new.ts", "a.ts", "old.ts", "renamed.ts", "del.ts"]
      );
      assert.deepEqual(
        extractMutatedPathsFromToolArgs("apply_patch", JSON.stringify({ patch })),
        ["sub/new.ts", "a.ts", "old.ts", "renamed.ts", "del.ts"]
      );

      const changes: string[] = [];
      const tool = createApplyPatchTool({
        rootDir: dir,
        onFilePatched: (c) => changes.push(`${c.operation}:${c.path}`)
      });
      const out = await tool.execute({ patch });
      assert.match(out, /4 个文件/);
      assert.equal(await readFile(join(dir, "sub/new.ts"), "utf-8"), "export const created = true;\n");
      assert.equal(await readFile(join(dir, "a.ts"), "utf-8"), "export function greet() {\n  return 'hello';\n}\n");
      assert.equal(await readFile(join(dir, "renamed.ts"), "utf-8"), "export const x = 2;\n");
      await assert.rejects(() => readFile(join(dir, "old.ts"), "utf-8"));
      await assert.rejects(() => readFile(join(dir, "del.ts"), "utf-8"));
      assert.equal(changes.length, 4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await t.test("任一文件上下文匹配失败或路径越界时原子中止，零副作用", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-patch-abort-"));
    try {
      await writeFile(join(dir, "ok.ts"), "line1\n", "utf-8");
      const tool = createApplyPatchTool({ rootDir: dir });

      const badPatch = [
        "*** Begin Patch",
        "*** Add File: created.ts",
        "+should-not-exist",
        "*** Update File: ok.ts",
        "-DOES_NOT_EXIST",
        "+changed",
        "*** End Patch"
      ].join("\n");
      await assert.rejects(() => tool.execute({ patch: badPatch }), /补丁匹配失败/);
      await assert.rejects(() => readFile(join(dir, "created.ts"), "utf-8"));

      const escapePatch = [
        "*** Begin Patch",
        "*** Add File: ../escape.ts",
        "+nope",
        "*** End Patch"
      ].join("\n");
      await assert.rejects(() => tool.execute({ patch: escapePatch }));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("microPruneOldToolOutputs 仅折叠旧的超长工具输出且不修改原数组", () => {
  const longText = "HEAD_" + "x".repeat(5000) + "_TAIL";
  const msgs: ChatMessage[] = [
    { role: "user", content: "start" },
    { role: "tool", content: longText, toolCallId: "1", toolName: "read_file" },
    { role: "tool", content: "short", toolCallId: "2", toolName: "read_file" },
    { role: "tool", content: longText, toolCallId: "3", toolName: "read_file" }
  ];
  const pruned = microPruneOldToolOutputs(msgs, { keepRecentToolMessages: 2, maxOldToolChars: 4000, headChars: 20, tailChars: 20 });
  assert.ok(pruned[1]!.content.includes("旧工具输出已微折叠"));
  assert.ok(pruned[1]!.content.startsWith("HEAD_"));
  assert.ok(pruned[1]!.content.endsWith("_TAIL"));
  assert.equal(pruned[2]!.content, "short");
  assert.equal(pruned[3]!.content, longText);
  // 原始消息未被修改
  assert.equal(msgs[1]!.content, longText);
});
