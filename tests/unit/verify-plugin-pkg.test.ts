import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
// @ts-expect-error scripts/verify-plugin-pkg.mjs is pure ESM JS
import { verifyPluginPackage } from "../../scripts/verify-plugin-pkg.mjs";

describe("外部 npm 插件包发布前校验 (verify-plugin-pkg)", () => {
  it("示例插件包 examples/lincode-plugin-hello 与 examples/07-sample-npm-plugin 校验通过", async () => {
    const hello = await verifyPluginPackage(resolve("examples/lincode-plugin-hello"));
    assert.equal(hello.name, "lincode-plugin-hello");
    assert.equal(hello.permissionTier, "readonly");

    const sample = await verifyPluginPackage(resolve("examples/07-sample-npm-plugin"));
    assert.equal(sample.name, "lincode-plugin-sample-echo");
    assert.equal(sample.permissionTier, "readonly");
  });

  it("拦截缺少 lincode 清单、非法 permissionTier、入口越界与 .env 泄露", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lincode-pkg-check-"));
    try {
      // 1. 缺少 lincode 字段
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "bad-pkg", version: "1.0.0", type: "module" }),
        "utf8"
      );
      await assert.rejects(() => verifyPluginPackage(dir), /缺少 lincode 插件清单/);

      // 2. 非法 permissionTier
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "bad-pkg",
          version: "1.0.0",
          type: "module",
          lincode: { apiVersion: "1.0", permissionTier: "root", entry: "./index.mjs" }
        }),
        "utf8"
      );
      await assert.rejects(() => verifyPluginPackage(dir), /非法的 lincode\.permissionTier/);

      // 3. 入口路径越界
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "bad-pkg",
          version: "1.0.0",
          type: "module",
          lincode: { apiVersion: "1.0", permissionTier: "readonly", entry: "../escape.mjs" }
        }),
        "utf8"
      );
      await assert.rejects(() => verifyPluginPackage(dir), /入口路径越界/);

      // 4. 包含敏感 .env 文件
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name: "bad-pkg",
          version: "1.0.0",
          type: "module",
          lincode: { apiVersion: "1.0", permissionTier: "readonly", entry: "./index.mjs" }
        }),
        "utf8"
      );
      writeFileSync(
        join(dir, "index.mjs"),
        'export default { id: "ok", version: "1.0.0", apiVersion: "1.0", activate() {} };',
        "utf8"
      );
      writeFileSync(join(dir, ".env"), "SECRET=123\n", "utf8");
      await assert.rejects(() => verifyPluginPackage(dir), /敏感环境文件/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
