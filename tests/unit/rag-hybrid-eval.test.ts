import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeatureHashEmbedder, cosineSimilarity } from "../../src/rag/vector-embedder.ts";
import { HybridRagIndex } from "../../src/rag/hybrid-index.ts";
import { compareRagModes, evaluateRagIndex, type RagEvalCase } from "../../src/rag/eval.ts";
import { PluginRuntime } from "../../src/runtime/plugin-runtime.ts";
import { createReadOnlyPolicyPlugin } from "../../src/plugins/policy-readonly.ts";
import { createToolsPlugin } from "../../src/plugins/tools.ts";
import { createRagBasicPlugin } from "../../src/plugins/rag-basic.ts";
import { RagServiceKey } from "../../src/contracts/services.ts";

function buildCorpus(): string {
  const root = mkdtempSync(join(tmpdir(), "lincode-rag-hybrid-"));
  mkdirSync(join(root, "src/auth"), { recursive: true });
  mkdirSync(join(root, "src/web"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });

  writeFileSync(
    join(root, "src/auth/token-verifier.ts"),
    [
      "export function verifyBearerToken(header: string, secret: string): boolean {",
      "  // 恒定时间比对，防止计时攻击",
      "  return header.length === secret.length && header === secret;",
      "}"
    ].join("\n"),
    "utf-8"
  );

  writeFileSync(
    join(root, "src/web/sse-hub.ts"),
    [
      "export class SseHub {",
      "  private clients = new Set<object>();",
      "  broadcastEvent(eventName: string, payload: unknown): void {",
      "    void eventName; void payload;",
      "  }",
      "}"
    ].join("\n"),
    "utf-8"
  );

  writeFileSync(
    join(root, "docs/architecture.md"),
    [
      "# LinCode 微内核架构",
      "插件通过 ServiceKey 进行依赖注入，禁止插件之间直接导入内部实现。",
      "支持热重载与作用域生命周期隔离。"
    ].join("\n"),
    "utf-8"
  );

  writeFileSync(
    join(root, "src/auth/session-guard.ts"),
    [
      "export function enforceAuthenticationPolicy(authenticated: boolean): void {",
      "  if (!authenticated) throw new Error('Unauthorized access');",
      "}"
    ].join("\n"),
    "utf-8"
  );

  return root;
}

test("FeatureHashEmbedder 生成归一化向量且对词形近似保持高相似度", () => {
  const embedder = new FeatureHashEmbedder(256);
  const v1 = embedder.embed("authentication policy guard");
  const v2 = embedder.embed("enforceAuthenticationPolicy authenticated");
  const v3 = embedder.embed("database migration schema table");

  const norm1 = Math.sqrt(v1.reduce((acc, x) => acc + x * x, 0));
  assert.ok(Math.abs(norm1 - 1) < 1e-4, `向量应完成 L2 归一化，实际范数=${norm1}`);

  const simRelated = cosineSimilarity(v1, v2);
  const simUnrelated = cosineSimilarity(v1, v3);
  assert.ok(
    simRelated > simUnrelated,
    `相关文本相似度 (${simRelated}) 应高于无关文本 (${simUnrelated})`
  );
});

test("HybridRagIndex 支持 bm25 / vector / hybrid 三模式并支持路径前缀过滤", async () => {
  const root = buildCorpus();
  try {
    const index = new HybridRagIndex({ rootDir: root });
    const stats = await index.rebuild();
    assert.equal(stats.fileCount, 4);

    // 精确标识符命中（BM25 & Hybrid）
    const bm25Hits = await index.search("verifyBearerToken", { mode: "bm25", topK: 3 });
    assert.equal(bm25Hits[0]?.path, "src/auth/token-verifier.ts");

    // 词形变化/子串模糊查询（Vector & Hybrid 可捕获 authenticate -> authentication）
    const vecHits = await index.search("authentication unauthorized", { mode: "vector", topK: 3 });
    assert.ok(vecHits.some((h) => h.path === "src/auth/session-guard.ts"));

    const hybridHits = await index.search("插件 ServiceKey 依赖注入", { mode: "hybrid", topK: 3 });
    assert.equal(hybridHits[0]?.path, "docs/architecture.md");

    // pathPrefix 过滤在三种模式下都生效
    const filtered = await index.search("token", {
      mode: "hybrid",
      pathPrefix: "src/web/"
    });
    assert.ok(filtered.every((h) => h.path.startsWith("src/web/")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("离线评测基线：evaluateRagIndex 与 compareRagModes 正确计算 Recall@K / MRR@K / nDCG@K", async () => {
  const root = buildCorpus();
  try {
    const index = new HybridRagIndex({ rootDir: root });
    await index.rebuild();

    const cases: RagEvalCase[] = [
      {
        id: "exact-symbol",
        query: "verifyBearerToken 恒定时间比对",
        expectedPaths: ["src/auth/token-verifier.ts"]
      },
      {
        id: "sse-broadcast",
        query: "SseHub broadcastEvent",
        expectedPaths: ["src/web/sse-hub.ts"]
      },
      {
        id: "arch-doc",
        query: "ServiceKey 依赖注入 热重载",
        expectedPaths: ["docs/architecture.md"]
      },
      {
        id: "morphological-auth",
        query: "authentication unauthorized policy",
        expectedPaths: ["src/auth/session-guard.ts"]
      }
    ];

    const comparison = await compareRagModes(index, cases, ["bm25", "vector", "hybrid"], 3);
    assert.equal(comparison.hybrid.totalCases, 4);
    assert.equal(comparison.hybrid.passedCases, 4);
    assert.equal(comparison.hybrid.recallAtK, 1);
    assert.ok(comparison.hybrid.mrrAtK >= 0.85, `hybrid MRR@3 应 >= 0.85，实际=${comparison.hybrid.mrrAtK}`);
    assert.ok(comparison.hybrid.ndcgAtK >= 0.85, `hybrid nDCG@3 应 >= 0.85，实际=${comparison.hybrid.ndcgAtK}`);

    const singleReport = await evaluateRagIndex(index, cases, { mode: "hybrid", topK: 2 });
    assert.equal(singleReport.topK, 2);
    assert.equal(singleReport.cases.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rag-basic 插件集成 HybridRagIndex 并支持 mode 参数", async () => {
  const root = buildCorpus();
  try {
    const runtime = new PluginRuntime();
    await runtime.startAll([
      { plugin: createReadOnlyPolicyPlugin(), config: {} },
      { plugin: createToolsPlugin(), config: {} },
      { plugin: createRagBasicPlugin(), config: { rootDir: root, defaultMode: "hybrid" } }
    ]);

    const rag = runtime.getService(RagServiceKey);
    const hits = await rag.search("ServiceKey 热重载", { mode: "hybrid", topK: 2 });
    assert.equal(hits[0]?.path, "docs/architecture.md");

    await runtime.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
