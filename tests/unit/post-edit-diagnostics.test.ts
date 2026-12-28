import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import {
  LspDiagnosticsServiceKey,
  PolicyServiceKey,
  ToolRegistryKey,
  type LspDiagnosticsService
} from "../../src/contracts/services.ts";
import { createFilesEditToolPlugin } from "../../src/plugins/builtin-tools.ts";
import { createFilesWriteToolPlugin } from "../../src/plugins/builtin-tools.ts";
import { createLspToolPlugin } from "../../src/plugins/builtin-tools.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import {
  formatPostEditDiagnostics,
  parsePostEditDiagnosticsMode
} from "../../src/tools/post-edit-diagnostics.ts";

describe("M2 编辑/写入后自动回显 LSP 诊断闭环", () => {
  it("parsePostEditDiagnosticsMode 校验模式并默认 lsp-only", () => {
    assert.equal(parsePostEditDiagnosticsMode(undefined), "lsp-only");
    assert.equal(parsePostEditDiagnosticsMode("lsp-only"), "lsp-only");
    assert.equal(parsePostEditDiagnosticsMode("auto"), "auto");
    assert.equal(parsePostEditDiagnosticsMode("off"), "off");
    assert.throws(() => parsePostEditDiagnosticsMode("invalid"), /postEditDiagnostics/);
  });

  it("formatPostEditDiagnostics 仅保留当前文件 error（上限 10 条），忽略非代码文件与异常", async () => {
    let calls = 0;
    const mockLsp: LspDiagnosticsService = {
      async checkFile() {
        calls += 1;
        return {
          source: "lsp",
          serverId: "typescript",
          diagnostics: [
            { path: "src/other.ts", line: 1, column: 1, severity: "error", message: "other error" },
            { path: "src/a.ts", line: 2, column: 3, severity: "warning", message: "warn" },
            ...Array.from({ length: 12 }, (_, i) => ({
              path: "src/a.ts",
              line: i + 10,
              column: 1,
              severity: "error" as const,
              code: `TS${i}`,
              message: `err ${i}`
            }))
          ]
        };
      }
    };

    const text = await formatPostEditDiagnostics("src/a.ts", mockLsp);
    assert.equal(calls, 1);
    assert.match(text, /\[自动诊断\] 当前文件发现 12 条错误/);
    assert.match(text, /TS0/);
    assert.match(text, /TS9/);
    assert.doesNotMatch(text, /TS10/);
    assert.doesNotMatch(text, /other error/);
    assert.doesNotMatch(text, /warn/);
    assert.match(text, /其余 2 条错误已省略/);

    assert.equal(await formatPostEditDiagnostics("README.md", mockLsp), "");
    assert.equal(await formatPostEditDiagnostics("src/a.ts", mockLsp, { mode: "off" }), "");
    assert.equal(calls, 1);

    const throwingLsp: LspDiagnosticsService = {
      async checkFile() {
        throw new Error("boom");
      }
    };
    assert.equal(await formatPostEditDiagnostics("src/a.ts", throwingLsp), "");
  });

  it("edit_file 与 write_file 自动消费 LspDiagnosticsServiceKey 并附加当前文件诊断", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-m2-diag-"));
    try {
      await writeFile(join(rootDir, "demo.ts"), "export const x: number = 1;\n", "utf-8");
      const mockLsp: LspDiagnosticsService = {
        async checkFile(relPath) {
          return {
            source: "lsp",
            serverId: "typescript",
            diagnostics: [
              {
                path: relPath,
                line: 1,
                column: 14,
                severity: "error",
                code: "TS2322",
                message: "Type 'string' is not assignable to type 'number'."
              }
            ]
          };
        }
      };

      const runtime = new PluginRuntime(() => ({ info() {}, warn() {}, error() {} }));
      try {
        await runtime.startAll([
          {
            plugin: {
              id: "mock-policy",
              version: "1.0.0",
              apiVersion: PLUGIN_API_VERSION,
              provides: [PolicyServiceKey],
              activate(ctx) {
                ctx.provide(PolicyServiceKey, { evaluate: async () => ({ decision: "allow" }) });
              }
            }
          },
          { plugin: createToolsPlugin() },
          {
            plugin: {
              id: "mock-lsp",
              version: "1.0.0",
              apiVersion: PLUGIN_API_VERSION,
              provides: [LspDiagnosticsServiceKey],
              activate(ctx) {
                ctx.provide(LspDiagnosticsServiceKey, mockLsp);
              }
            }
          },
          { plugin: createFilesEditToolPlugin(), config: { rootDir } },
          { plugin: createFilesWriteToolPlugin(), config: { rootDir } }
        ]);
        const registry = runtime.getService(ToolRegistryKey);
        const editOut = await registry.get("edit_file")!.execute({
          path: "demo.ts",
          target: "const x: number = 1;",
          replacement: 'const x: number = "bad";'
        });
        assert.match(editOut, /\[自动诊断\]/);
        assert.match(editOut, /TS2322/);

        const writeOut = await registry.get("write_file")!.execute({
          path: "demo2.ts",
          content: 'export const y: number = "oops";\n'
        });
        assert.match(writeOut, /\[自动诊断\]/);
        assert.match(writeOut, /demo2\.ts:1:14/);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("tool-lsp 提供 LspDiagnosticsServiceKey，lspOnly 模式下无 LSP 时优雅返回 unavailable", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "lincode-m2-lsp-"));
    try {
      await writeFile(join(rootDir, "plain.xyz"), "hello\n", "utf-8");
      const runtime = new PluginRuntime(() => ({ info() {}, warn() {}, error() {} }));
      try {
        await runtime.startAll([
          {
            plugin: {
              id: "mock-policy",
              version: "1.0.0",
              apiVersion: PLUGIN_API_VERSION,
              provides: [PolicyServiceKey],
              activate(ctx) {
                ctx.provide(PolicyServiceKey, { evaluate: async () => ({ decision: "allow" }) });
              }
            }
          },
          { plugin: createToolsPlugin() },
          { plugin: createLspToolPlugin(rootDir) }
        ]);
        const lsp = runtime.getService(LspDiagnosticsServiceKey);
        const res = await lsp.checkFile("plain.xyz", { lspOnly: true, timeoutMs: 300 });
        assert.equal(res.source, "unavailable");
        assert.deepEqual(res.diagnostics, []);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
