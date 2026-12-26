import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { SandboxService } from "../../src/contracts/services.ts";
import { createGrepTool } from "../../src/tools/code-search.ts";
import { createShellExecTool, formatHeadTailUtf8 } from "../../src/tools/shell-exec.ts";

describe("M4 ripgrep 优先检索引擎与 Shell 大输出落盘", () => {
  it("grep (js/auto) 支持 files_with_matches、count、offset、headLimit 且排除 .env", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-m4-grep-"));
    try {
      await writeFile(join(rootDir, "a.ts"), "needle one\nneedle two\nother\n", "utf-8");
      await writeFile(join(rootDir, "b.ts"), "needle three\n", "utf-8");
      await writeFile(join(rootDir, ".env"), "SECRET=needle_secret\n", "utf-8");

      for (const backend of ["js", "auto"] as const) {
        const grep = createGrepTool({ rootDir, backend });

        const filesOut = await grep.execute({ pattern: "needle", outputMode: "files_with_matches" });
        assert.match(filesOut, /a\.ts/);
        assert.match(filesOut, /b\.ts/);
        assert.doesNotMatch(filesOut, /\.env/);

        const countOut = await grep.execute({ pattern: "needle", outputMode: "count" });
        assert.match(countOut, /a\.ts:2/);
        assert.match(countOut, /b\.ts:1/);
        assert.doesNotMatch(countOut, /\.env/);

        const pagedOut = await grep.execute({
          pattern: "needle",
          outputMode: "content",
          offset: 1,
          headLimit: 1
        });
        assert.match(pagedOut, /已截断/);
        assert.match(pagedOut, /第 2-2 项/);
        assert.doesNotMatch(pagedOut, /\.env/);
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("formatHeadTailUtf8 保留头尾内容并在超限时标记省略", () => {
    const short = formatHeadTailUtf8("hello", 100);
    assert.equal(short.truncated, false);
    assert.equal(short.text, "hello");

    const longText = `HEAD_MARKER_${"x".repeat(400)}_TAIL_MARKER`;
    const clipped = formatHeadTailUtf8(longText, 180);
    assert.equal(clipped.truncated, true);
    assert.match(clipped.text, /^HEAD_MARKER_/);
    assert.match(clipped.text, /已省略中间输出/);
    assert.match(clipped.text, /_TAIL_MARKER$/);
  });

  it("run_command 超限输出自动落盘至 tool-outputs 并返回首尾预览与 outputFile", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-m4-shell-"));
    try {
      const fullStdout = `START_LINE\n${"A".repeat(800)}\nEND_LINE`;
      const mockSandbox: SandboxService = {
        getInfo: () => ({
          kind: "local",
          rootDir,
          networkEnabled: false,
          isolatedEnv: true,
          description: "mock local sandbox"
        }),
        async execute(req) {
          if (req.command === "short") {
            return { exitCode: 0, stdout: "ok", stderr: "", truncated: false, sandboxKind: "local", durationMs: 1 };
          }
          return { exitCode: 0, stdout: fullStdout, stderr: "", truncated: false, sandboxKind: "local", durationMs: 2 };
        }
      };

      const tool = createShellExecTool({
        rootDir,
        maxOutputBytes: 256,
        sandbox: mockSandbox,
        timeoutBehavior: "kill"
      });

      const shortRes = JSON.parse(await tool.execute({ command: "short" })) as Record<string, unknown>;
      assert.equal(shortRes["truncated"], false);
      assert.equal(shortRes["outputFile"], undefined);
      assert.equal(existsSync(join(rootDir, ".lincode", "tool-outputs")), false);

      const bigRes = JSON.parse(await tool.execute({ command: "big" })) as Record<string, unknown>;
      assert.equal(bigRes["truncated"], true);
      assert.equal(typeof bigRes["outputFile"], "string");
      assert.match(String(bigRes["stdout"]), /START_LINE/);
      assert.match(String(bigRes["stdout"]), /已省略中间输出/);
      assert.match(String(bigRes["stdout"]), /END_LINE/);
      const relFile = String(bigRes["outputFile"]);
      const savedContent = await readFile(join(rootDir, relFile), "utf-8");
      assert.match(savedContent, /START_LINE/);
      assert.ok(savedContent.includes("A".repeat(800)));
      assert.match(savedContent, /END_LINE/);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
