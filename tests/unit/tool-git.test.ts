/**
 * LinCode - tool-git 插件与 Git 工具单元测试（基于临时 git 仓库）
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGitBlameTool,
  createGitBranchTool,
  createGitCommitTool,
  createGitDiffTool,
  createGitLogTool,
  createGitStashTool,
  createGitStatusTool,
  createGitWorktreeTool
} from "../../src/tools/git-tools.ts";

function initTempRepo(dir: string): void {
  execFileSync("git", ["init"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Tester"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, windowsHide: true });
}

test("tool-git 原生工具链与安全边界", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-git-"));
  try {
    initTempRepo(dir);
    await writeFile(join(dir, "a.txt"), "hello\nworld\n", "utf-8");

    const status = createGitStatusTool({ rootDir: dir });
    const diff = createGitDiffTool({ rootDir: dir });
    const log = createGitLogTool({ rootDir: dir });
    const blame = createGitBlameTool({ rootDir: dir });
    const branch = createGitBranchTool({ rootDir: dir });
    const commit = createGitCommitTool({ rootDir: dir });
    const stash = createGitStashTool({ rootDir: dir });
    const worktree = createGitWorktreeTool({ rootDir: dir });

    assert.match(await status.execute({}), /a\.txt/);
    await commit.execute({ message: "init commit", paths: ["a.txt"] });
    assert.match(await log.execute({ limit: 5 }), /init commit/);
    assert.match(await blame.execute({ path: "a.txt", startLine: 1, endLine: 2 }), /Tester/);
    assert.match(await branch.execute({}), /\*/);

    await writeFile(join(dir, "a.txt"), "hello\nlincode\n", "utf-8");
    assert.match(await diff.execute({}), /-world/);
    assert.match(await diff.execute({}), /\+lincode/);

    // 参数注入与越界拦截
    await assert.rejects(() => diff.execute({ base: "--exec=evil" }), /非法 base/);
    await assert.rejects(() => commit.execute({ message: "x", paths: ["../escape.txt"] }), /权限拒绝|路径/);
    await assert.rejects(() => worktree.execute({ action: "add", path: "../wt-out" }), /权限拒绝|路径/);

    // stash push & pop
    await stash.execute({ action: "push", message: "wip" });
    assert.equal(await readFile(join(dir, "a.txt"), "utf-8"), "hello\nworld\n");
    assert.match(await stash.execute({ action: "list" }), /wip/);
    await stash.execute({ action: "pop" });
    assert.equal(await readFile(join(dir, "a.txt"), "utf-8"), "hello\nlincode\n");

    // worktree list
    assert.match(await worktree.execute({ action: "list" }), /\[/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("tool-git 兼容符号链接/别名工作区根路径（如 Windows 8.3 短路径）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lincode-git-real-"));
  const aliasParent = await mkdtemp(join(tmpdir(), "lincode-git-alias-"));
  try {
    initTempRepo(dir);
    const aliasDir = join(aliasParent, "repo-link");
    await symlink(dir, aliasDir, process.platform === "win32" ? "junction" : "dir");
    await writeFile(join(dir, "b.txt"), "alias root\n", "utf-8");

    const commit = createGitCommitTool({ rootDir: aliasDir });
    const blame = createGitBlameTool({ rootDir: aliasDir });

    await commit.execute({ message: "alias root commit", paths: ["b.txt"] });
    assert.match(await blame.execute({ path: "b.txt", startLine: 1, endLine: 1 }), /Tester/);
  } finally {
    await rm(aliasParent, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }
});
