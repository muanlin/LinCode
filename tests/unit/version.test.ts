/**
 * LinCode - 版本号解析与开发版标识单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseSemver } from "../../src/core/semver.ts";
import {
  APP_VERSION,
  PACKAGE_VERSION,
  resolveAppVersion,
  resolveDevVersionFromGitInfo
} from "../../src/version.ts";

test("版本解析：resolveDevVersionFromGitInfo 仅返回正式版或 wip 版本", () => {
  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD, tag: v1.9.1",
      shortHash: "d436638",
      subject: "1.9.1"
    }),
    "1.9.1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> master",
      shortHash: "d436638",
      subject: "1.9.1"
    }),
    "1.9.1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> main",
      shortHash: "d436638",
      subject: "1.9.1"
    }),
    "1.9.1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "abc1234",
      subject: "1.9.1-wip.0.1"
    }),
    "1.9.1-wip.0.1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "7abf606",
      subject: "chore(release): 同步 1.9.1 正式发布基线至 dev/cloud",
      matchesReleaseTree: true
    }),
    "1.9.1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "7abf606",
      subject: "chore(release): 同步 1.9.1 正式发布基线至 dev/cloud",
      matchesReleaseTree: false
    }),
    "1.9.1-wip"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.1", {
      decorations: "HEAD -> feat/demo",
      shortHash: "",
      subject: "feat: demo",
      matchesReleaseTree: false
    }),
    "1.9.1-wip"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.9.0-rc.1", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "abc1234",
      subject: "1.9.0-wip.0.1"
    }),
    "1.9.0-rc.1"
  );
});

test("版本解析：PACKAGE_VERSION 与 APP_VERSION 保持合法且不含 -dev", () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf-8")) as {
    version: string;
  };
  assert.equal(PACKAGE_VERSION, pkg.version);
  assert.equal(APP_VERSION, resolveAppVersion());
  assert.ok(parseSemver(APP_VERSION), `APP_VERSION 应为合法 SemVer: ${APP_VERSION}`);
  assert.doesNotMatch(APP_VERSION, /-dev\b/);
  assert.match(APP_VERSION, /^\d+\.\d+\.\d+(?:-wip(?:\.[0-9A-Za-z-]+)*)?$/);
});
