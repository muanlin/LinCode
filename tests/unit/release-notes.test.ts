/**
 * LinCode - 结构化提交信息 -> Release 更新日志提取脚本单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  RELEASE_FOOTER_MARKER,
  extractReleaseNotesFromCommits,
  parseStructuredCommitMessage
  // @ts-expect-error 纯 Node ESM 脚本，无 .d.ts 声明文件
} from "../../scripts/extract-release-notes.mjs";

test("parseStructuredCommitMessage 解析三层无符号提交并过滤工程与维护", () => {
  const msg = `1.7.4

新增
  1. 多文件原子编辑：新增 apply_patch 工具，支持一次性事务修改多个文件。

优化
  1. 更新体验与设置页：新增侧边栏版本提醒与跳过此版本选项。#123
  2. 长对话上下文：自动裁剪早期冗长工具输出。

修复
  1. 修复历史压缩后工具参数被误重放的问题。

工程与维护
  1. 重构参数化更新器（src/updater/index.ts）：剥离页脚声明。
  2. 同步版本号至 1.7.4。`;

  const parsed = parseStructuredCommitMessage(msg);
  assert.deepEqual(parsed.sections["新增"], ["多文件原子编辑：新增 apply_patch 工具，支持一次性事务修改多个文件。"]);
  assert.deepEqual(parsed.sections["优化"], [
    "更新体验与设置页：新增侧边栏版本提醒与跳过此版本选项。#123",
    "长对话上下文：自动裁剪早期冗长工具输出。"
  ]);
  assert.deepEqual(parsed.sections["修复"], ["修复历史压缩后工具参数被误重放的问题。"]);
  assert.equal(parsed.engineering.length, 2);
  assert.equal(parsed.legacyItems.length, 0);
});

test("extractReleaseNotesFromCommits 聚合去重、过滤工程条目并附加签名页脚", () => {
  const c1 = `1.7.4

新增
  1. 新增侧边栏有新版本提醒。

工程与维护
  1. 内部重构 src/plugins/updater.ts`;

  const c2 = `1.7.4

新增
  1. 新增侧边栏有新版本提醒。
  2. 新增跳过此版本按钮。

修复
  1、修复旧版更新弹窗截断说明的问题。`;

  const md = extractReleaseNotesFromCommits([c1, c2], {
    version: "v1.7.4",
    date: "2026-12-30",
    includeCodeSigningFooter: true
  });

  assert.match(md, /^\[1\.7\.4\] - 2026-12-30/);
  assert.match(md, /### 新增\n- 新增侧边栏有新版本提醒。\n- 新增跳过此版本按钮。/);
  assert.match(md, /### 修复\n- 修复旧版更新弹窗截断说明的问题。/);
  assert.doesNotMatch(md, /工程与维护/);
  assert.doesNotMatch(md, /src\/plugins\/updater\.ts/);
  assert.ok(md.includes(RELEASE_FOOTER_MARKER));
  assert.ok(md.indexOf("### 新增") < md.indexOf(RELEASE_FOOTER_MARKER));
});

test("extractReleaseNotesFromCommits 兼容旧式无分类纯编号提交兜底", () => {
  const legacy = `1.7.3

1. 合并内置工具插件并新增多文件原子补丁能力。
2. 重构更新器为通用参数化模块。`;

  const md = extractReleaseNotesFromCommits([legacy], { version: "1.7.3", date: "2026-12-28" });
  assert.match(md, /^\[1\.7\.3\] - 2026-12-28/);
  assert.match(md, /### 变更\n- 合并内置工具插件并新增多文件原子补丁能力。\n- 重构更新器为通用参数化模块。/);
});
test("signing status is reported without claiming unsigned assets are signed", () => {
  const md = extractReleaseNotesFromCommits(["1.9.2\n\n修复\n  1. 修复"], {
    version: "v1.9.2", signingStatus: "unsigned"
  });
  assert.match(md, /not Authenticode-signed/);
  assert.doesNotMatch(md, /Free code signing provided/);
  assert.ok(md.includes(RELEASE_FOOTER_MARKER));
});
