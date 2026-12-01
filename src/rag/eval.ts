/**
 * LinCode - RAG 离线检索评测基线 (Recall@K / MRR@K / nDCG@K)
 */

import type { RagSearchHit, RagSearchMode, RagSearchOptions } from "../contracts/services.ts";

export interface RagEvalRetriever {
  search(query: string, options?: RagSearchOptions): Promise<RagSearchHit[]> | RagSearchHit[];
}

export interface RagEvalCase {
  id: string;
  query: string;
  expectedPaths: readonly string[];
  pathPrefix?: string | undefined;
}

export interface RagEvalCaseResult {
  id: string;
  query: string;
  hitPaths: readonly string[];
  recallAtK: number;
  reciprocalRank: number;
  ndcgAtK: number;
  latencyMs: number;
  passed: boolean;
}

export interface RagEvalReport {
  mode: RagSearchMode;
  topK: number;
  totalCases: number;
  passedCases: number;
  recallAtK: number;
  mrrAtK: number;
  ndcgAtK: number;
  avgLatencyMs: number;
  cases: readonly RagEvalCaseResult[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

function computeDcg(relevances: readonly number[]): number {
  let dcg = 0;
  for (let i = 0; i < relevances.length; i++) {
    const rel = relevances[i]!;
    if (rel > 0) {
      dcg += rel / Math.log2(i + 2);
    }
  }
  return dcg;
}

export async function evaluateRagIndex(
  retriever: RagEvalRetriever,
  cases: readonly RagEvalCase[],
  options: { topK?: number | undefined; mode?: RagSearchMode | undefined } = {}
): Promise<RagEvalReport> {
  const topK = Math.max(1, Math.floor(options.topK ?? 5));
  const mode: RagSearchMode = options.mode ?? "hybrid";

  const results: RagEvalCaseResult[] = [];
  let sumRecall = 0;
  let sumMrr = 0;
  let sumNdcg = 0;
  let sumLatency = 0;
  let passedCases = 0;

  for (const item of cases) {
    const expected = new Set(item.expectedPaths.map(normalizePath));
    const start = performance.now();
    const hits = await retriever.search(item.query, {
      topK,
      mode,
      pathPrefix: item.pathPrefix
    });
    const latencyMs = Number((performance.now() - start).toFixed(3));

    // 去重文件路径以计算文档级 Recall@K / MRR@K / nDCG@K
    const uniquePaths: string[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      const p = normalizePath(hit.path);
      if (!seen.has(p)) {
        seen.add(p);
        uniquePaths.push(p);
      }
    }

    const relevances = uniquePaths.map((p) => (expected.has(p) ? 1 : 0));
    const matchedCount = relevances.reduce<number>((acc, v) => acc + v, 0);
    const recallAtK = expected.size > 0 ? matchedCount / expected.size : 0;

    const firstRank = relevances.findIndex((r) => r === 1);
    const reciprocalRank = firstRank >= 0 ? 1 / (firstRank + 1) : 0;

    const idealCount = Math.min(expected.size, topK);
    const idealRelevances = Array.from({ length: idealCount }, () => 1);
    const idcg = computeDcg(idealRelevances);
    const ndcgAtK = idcg > 0 ? computeDcg(relevances) / idcg : 0;

    const passed = matchedCount > 0;
    if (passed) passedCases += 1;

    sumRecall += recallAtK;
    sumMrr += reciprocalRank;
    sumNdcg += ndcgAtK;
    sumLatency += latencyMs;

    results.push({
      id: item.id,
      query: item.query,
      hitPaths: uniquePaths,
      recallAtK: Number(recallAtK.toFixed(4)),
      reciprocalRank: Number(reciprocalRank.toFixed(4)),
      ndcgAtK: Number(ndcgAtK.toFixed(4)),
      latencyMs,
      passed
    });
  }

  const total = cases.length || 1;
  return {
    mode,
    topK,
    totalCases: cases.length,
    passedCases,
    recallAtK: Number((sumRecall / total).toFixed(4)),
    mrrAtK: Number((sumMrr / total).toFixed(4)),
    ndcgAtK: Number((sumNdcg / total).toFixed(4)),
    avgLatencyMs: Number((sumLatency / total).toFixed(3)),
    cases: results
  };
}

export async function compareRagModes(
  retriever: RagEvalRetriever,
  cases: readonly RagEvalCase[],
  modes: readonly RagSearchMode[] = ["bm25", "vector", "hybrid"],
  topK = 5
): Promise<Record<RagSearchMode, RagEvalReport>> {
  const out = {} as Record<RagSearchMode, RagEvalReport>;
  for (const mode of modes) {
    out[mode] = await evaluateRagIndex(retriever, cases, { mode, topK });
  }
  return out;
}
