/**
 * LinCode - P22 Web 前端 ESM 辅助模块纯单元测试 (formatters.js)
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  filterModalItems,
  formatArgsPreview,
  formatModelDisplayName,
  formatThinkingLabel,
  isToolExpandable,
  isToolGroupCollapsed,
  mergeSlashCommandLists,
  resolveToolDisplay
  // @ts-expect-error 纯浏览器 ESM JS 模块，无 .d.ts 声明文件
} from "../../src/web/public/formatters.js";

test("P22 Web 前端 ESM 纯函数单元测试 (formatters.js)", () => {
  assert.equal(formatModelDisplayName("deepseek:deepseek-flash"), "DeepSeek-V4.1-Flash-1017");
  assert.equal(formatModelDisplayName("openai:gpt-4o-mini"), "GPT 4o Mini");
  assert.equal(formatModelDisplayName(""), "LinCode");

  assert.deepEqual(formatThinkingLabel("high"), { text: "思考: 高", isDefault: false });
  assert.deepEqual(formatThinkingLabel(undefined), { text: "默认", isDefault: true });

  const preview = formatArgsPreview(JSON.stringify({ path: "src/index.ts", text: "a".repeat(60) }));
  assert.match(preview, /path: src\/index\.ts/);
  assert.match(preview, /\.\.\./);

  const editDisplay = resolveToolDisplay({
    name: "edit_file",
    rawArguments: JSON.stringify({ path: "foo.ts", target: "oldLine", replacement: "newLine" }),
    argsPreview: "foo.ts"
  });
  assert.equal(editDisplay.headerArgs, "foo.ts");
  assert.equal(editDisplay.colorizeDiff, true);
  assert.equal(editDisplay.expandableText, "- oldLine\n+ newLine");

  assert.equal(
    isToolExpandable({ name: "edit_file", status: "ok", rawArguments: JSON.stringify({ path: "a", target: "x" }) }),
    true
  );
  assert.equal(isToolExpandable({ name: "edit_file", status: "running", rawArguments: "{}" }), false);

  const group3 = [{ callId: "c1" }, { callId: "c2" }, { callId: "c3" }];
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set()), true);
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set(["c1"])), false);

  const items = [
    { id: "h1", label: "Group", isHeader: true },
    { id: "m1", label: "DeepSeek-V4", description: "fast model" },
    { id: "m2", label: "Claude", description: "sonnet" }
  ];
  assert.equal(filterModalItems(items, "").length, 3);
  const filtered = filterModalItems(items, "fast");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, "m1");

  const merged = mergeSlashCommandLists([{ name: "custom-cmd", description: "扩展命令" }], "/hooks") as Array<{
    name: string;
  }>;
  assert.ok(merged.some((c) => c.name === "/hooks"));
});
