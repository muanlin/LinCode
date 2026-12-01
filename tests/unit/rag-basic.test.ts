import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  CommandRegistryKey,
  RagServiceKey,
  ToolExecutorKey,
  ToolRegistryKey
} from "../../src/contracts/services.ts";
import { Bm25Index, tokenizeForRag } from "../../src/rag/bm25-index.ts";

describe("RAG 代码与文档检索增强 (rag-basic)", () => {
  it("1. tokenizeForRag 正确拆分 camelCase、snake_case 与中文双字", () => {
    const tokens = tokenizeForRag("verifyBearerToken user_session 会话分叉");
    assert.ok(tokens.includes("verifybearertoken"));
    assert.ok(tokens.includes("verify"));
    assert.ok(tokens.includes("bearer"));
    assert.ok(tokens.includes("token"));
    assert.ok(tokens.includes("user"));
    assert.ok(tokens.includes("session"));
    assert.ok(tokens.includes("会话"));
    assert.ok(tokens.includes("分叉"));
  });

  it("2. Bm25Index 准确排序相关代码片段并排除 .env / .git / node_modules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-rag-bm25-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "docs"), { recursive: true });
      await mkdir(join(dir, ".git"), { recursive: true });
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });

      await writeFile(
        join(dir, "src", "auth.ts"),
        "export function verifyBearerToken(header: string): boolean {\n  return header.startsWith('Bearer ');\n}\n"
      );
      await writeFile(
        join(dir, "src", "math.ts"),
        "export function addNumbers(a: number, b: number): number {\n  return a + b;\n}\n"
      );
      await writeFile(
        join(dir, "docs", "guide.md"),
        "# 权限策略说明\n\n在 Plan 模式下仅允许只读检索工具，禁止修改工作区文件。\n"
      );
      await writeFile(join(dir, ".env"), "SECRET_KEY=verifyBearerToken_leak\n");
      await writeFile(join(dir, ".git", "config"), "verifyBearerToken\n");
      await writeFile(join(dir, "node_modules", "pkg", "index.js"), "verifyBearerToken\n");

      const index = new Bm25Index({ rootDir: dir });
      const stats = await index.rebuild();
      assert.equal(stats.fileCount, 3);

      const codeHits = index.search("verifyBearerToken");
      assert.ok(codeHits.length >= 1);
      assert.equal(codeHits[0]?.path, "src/auth.ts");
      assert.equal(codeHits.some((h) => h.path.includes(".env") || h.path.includes(".git") || h.path.includes("node_modules")), false);

      const docHits = index.search("Plan 模式 只读检索");
      assert.ok(docHits.length >= 1);
      assert.equal(docHits[0]?.path, "docs/guide.md");

      const filtered = index.search("verifyBearerToken", { pathPrefix: "docs/" });
      assert.equal(filtered.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("3. rag-basic 插件在 Plan 模式下可用、支持 reindex 与 /rag 命令并在卸载时清理", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lincode-rag-plugin-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src", "hello.ts"), "export const greetingMessage = 'hello lincode';\n");

      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "mode-manager", config: { defaultMode: "plan" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "commands" },
            { id: "rag-basic", config: { rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      const executor = runtime.getService(ToolExecutorKey);
      const searchRes = await executor.execute({
        id: "rag-1",
        name: "rag_search",
        rawArguments: JSON.stringify({ query: "greetingMessage" })
      });
      assert.equal(searchRes.ok, true, searchRes.output);
      const parsed = JSON.parse(searchRes.output) as { hits: Array<{ path: string }> };
      assert.equal(parsed.hits[0]?.path, "src/hello.ts");

      // 新增文件后调用 rag_reindex 立即生效
      await writeFile(join(dir, "src", "added.ts"), "export const uniqueAddedSymbol = 42;\n");
      const reindexRes = await executor.execute({
        id: "rag-2",
        name: "rag_reindex",
        rawArguments: "{}"
      });
      assert.equal(reindexRes.ok, true);

      const searchAdded = await executor.execute({
        id: "rag-3",
        name: "rag_search",
        rawArguments: JSON.stringify({ query: "uniqueAddedSymbol" })
      });
      assert.equal(searchAdded.ok, true);
      assert.match(searchAdded.output, /src\/added\.ts/);

      const commands = runtime.getService(CommandRegistryKey);
      const logs: string[] = [];
      const handled = await commands.execute("/rag uniqueAddedSymbol", dir, {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
        raw: (m) => logs.push(m)
      });
      assert.equal(handled, true);
      assert.ok(logs.some((l) => l.includes("src/added.ts")));

      await runtime.unmount("rag-basic");
      assert.equal(runtime.hasService(RagServiceKey), false);
      assert.equal(runtime.getService(ToolRegistryKey).get("rag_search"), undefined);
      assert.equal(commands.get("rag"), undefined);

      await runtime.shutdown();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
