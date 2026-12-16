/**
 * Node.js SEA 单文件可执行程序资产层与 .exe 自更新器单元测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getSeaAssetBuffer,
  getSeaAssetText,
  isSeaRuntime,
  listSeaAssetKeys
} from "../../src/core/shared/sea-assets.ts";
import { resolveLinCodePackageRoot } from "../../src/core/shared/package-root.ts";
import {
  applySeaBinaryUpdate,
  resolveSeaAssetName
} from "../../src/updater/sea-update.ts";

describe("Node.js SEA 资产读取与单文件自更新", () => {
  it("常规 Node 运行时下 SEA 探测与资产读取安全返回空值", () => {
    assert.equal(isSeaRuntime(), false);
    assert.equal(getSeaAssetText("package.json"), undefined);
    assert.equal(getSeaAssetBuffer("src/web/public/index.html"), undefined);
    assert.deepEqual(listSeaAssetKeys(), []);
    assert.ok(resolveLinCodePackageRoot(undefined).length > 0);
  });

  it("resolveSeaAssetName 按平台与架构生成规范 Release 资产名", () => {
    assert.equal(resolveSeaAssetName("win32", "x64"), "lincode-win-x64.exe");
    assert.equal(resolveSeaAssetName("darwin", "arm64"), "lincode-darwin-arm64");
    assert.equal(resolveSeaAssetName("linux", "x64"), "lincode-linux-x64");
  });

  it("applySeaBinaryUpdate 支持 dryRun 预览、PE 文件头校验与 Windows 原子替换", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-sea-upd-"));
    try {
      const fakeExe = join(dir, "lincode.exe");
      await writeFile(fakeExe, Buffer.from("MZ-old-binary-content-123456"));

      // 1. dryRun 预览不改磁盘
      const dryRes = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode",
        tag: "v1.5.6",
        execPath: fakeExe,
        platform: "win32",
        arch: "x64",
        dryRun: true
      });
      assert.equal(dryRes.ok, true);
      assert.equal(dryRes.updated, false);
      assert.ok(dryRes.message.includes("lincode-win-x64.exe"));

      // 2. 非法 PE 头被拦截
      const badRes = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode",
        tag: "v1.5.6",
        execPath: fakeExe,
        platform: "win32",
        arch: "x64",
        fetchImpl: (async () =>
          new Response(new Uint8Array(Buffer.from("NOT-A-VALID-PE-BINARY")), {
            status: 200
          })) as unknown as typeof fetch
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.updated, false);
      assert.ok(badRes.message.includes("PE"));

      // 3. 合法 PE 二进制完成 .old 备份与原子替换
      const newPayload = Buffer.from("MZ-new-binary-v1.5.6-payload");
      const okRes = await applySeaBinaryUpdate({
        repo: "muanlin/LinCode",
        tag: "v1.5.6",
        execPath: fakeExe,
        platform: "win32",
        arch: "x64",
        fetchImpl: (async () =>
          new Response(new Uint8Array(newPayload), {
            status: 200
          })) as unknown as typeof fetch
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.updated, true);
      assert.equal((await readFile(fakeExe)).toString("utf-8"), newPayload.toString("utf-8"));
      assert.equal(
        (await readFile(`${fakeExe}.old`)).toString("utf-8"),
        "MZ-old-binary-content-123456"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
