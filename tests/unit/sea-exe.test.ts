/**
 * Node.js SEA 单文件可执行程序资产层单元测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getSeaAssetBuffer,
  getSeaAssetText,
  isSeaRuntime,
  listSeaAssetKeys
} from "../../src/core/sea-assets.ts";
import { resolveLinCodePackageRoot } from "../../src/core/package-root.ts";

describe("Node.js SEA 资产读取", () => {
  it("常规 Node 运行时下 SEA 探测与资产读取安全返回空值", () => {
    assert.equal(isSeaRuntime(), false);
    assert.equal(getSeaAssetText("package.json"), undefined);
    assert.equal(getSeaAssetBuffer("src/web/public/index.html"), undefined);
    assert.deepEqual(listSeaAssetKeys(), []);
    assert.ok(resolveLinCodePackageRoot(undefined).length > 0);
  });
});
