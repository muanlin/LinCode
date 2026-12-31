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

test("版本解析：resolveDevVersionFromGitInfo 区分正式发布与开发提交", () => {
  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD, tag: v1.8.0",
      shortHash: "57af74d",
      subject: "1.8.0"
    }),
    "1.8.0"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD -> master",
      shortHash: "57af74d",
      subject: "1.8.0"
    }),
    "1.8.0"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD -> main",
      shortHash: "57af74d",
      subject: "1.8.0"
    }),
    "1.8.0"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "f795465",
      subject: "1.8.0-wip.0.12"
    }),
    "1.8.0-wip.0.12"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD -> dev/cloud",
      shortHash: "c7f89d1",
      subject: "chore(release): 同步 1.8.0 正式发布基线至 dev/cloud"
    }),
    "1.8.0-dev.gc7f89d1"
  );

  assert.equal(
    resolveDevVersionFromGitInfo("1.8.0", {
      decorations: "HEAD -> feat/demo",
      shortHash: "",
      subject: "feat: demo"
    }),
    "1.8.0-dev"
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

test("版本解析：PACKAGE_VERSION 与 APP_VERSION 保持一致且为合法 SemVer", () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), "package.json"), "utf-8")) as {
    version: string;
  };
  assert.equal(PACKAGE_VERSION, pkg.version);
  assert.equal(APP_VERSION, resolveAppVersion());
  assert.ok(parseSemver(APP_VERSION), `APP_VERSION 应为合法 SemVer: ${APP_VERSION}`);
});
