/**
 * LinCode - 混合检索 RAG 引擎（BM25 + 向量相似度 + RRF 倒数排序融合）
 */

import type {
  RagIndexStats,
  RagSearchHit,
  RagSearchMode,
  RagSearchOptions
} from "../contracts/services.ts";
import { Bm25Index, type Bm25IndexOptions, type RagChunk } from "./bm25-index.ts";
import {
  FeatureHashEmbedder,
  cosineSimilarity,
  type TextEmbedder
} from "./vector-embedder.ts";

export interface HybridRagIndexOptions extends Bm25IndexOptions {
  embedder?: TextEmbedder | undefined;
  rrfK?: number | undefined;
  bm25Weight?: number | undefined;
  vectorWeight?: number | undefined;
}

export class HybridRagIndex {
  private readonly bm25: Bm25Index;
  private readonly embedder: TextEmbedder;
  private readonly rrfK: number;
  private readonly bm25Weight: number;
  private readonly vectorWeight: number;
  private chunkVectors: Float32Array[] = [];

  constructor(options: HybridRagIndexOptions) {
    this.bm25 = new Bm25Index(options);
    this.embedder = options.embedder ?? new FeatureHashEmbedder(256);
    this.rrfK = Math.max(1, options.rrfK ?? 60);
    this.bm25Weight = options.bm25Weight ?? 0.6;
    this.vectorWeight = options.vectorWeight ?? 0.4;
  }

  getStats(): RagIndexStats {
    return this.bm25.getStats();
  }

  async rebuild(): Promise<RagIndexStats> {
    const stats = await this.bm25.rebuild();
    const chunks = this.bm25.getChunks();
    const vectors: Float32Array[] = [];
    for (const chunk of chunks) {
      const vec = await this.embedder.embed(`${chunk.path}\n${chunk.text}`);
      vectors.push(vec);
    }
    this.chunkVectors = vectors;
    return stats;
  }

  async search(query: string, options: RagSearchOptions = {}): Promise<RagSearchHit[]> {
    const trimmed = query.trim();
    const chunks = this.bm25.getChunks();
    if (!trimmed || chunks.length === 0) {
      return [];
    }

    const mode: RagSearchMode = options.mode ?? "hybrid";
    if (mode === "bm25") {
      return this.bm25.search(trimmed, options);
    }

    const topK = Math.max(1, Math.min(20, Math.floor(options.topK ?? 5)));
    const maxSnippetChars = Math.max(120, Math.floor(options.maxSnippetChars ?? 800));
    const prefix = options.pathPrefix?.replace(/\\/g, "/").replace(/^\/+/, "");

    const vectorHits = await this.searchVector(trimmed, {
      chunks,
      topK: mode === "vector" ? topK : Math.max(topK * 4, 24),
      maxSnippetChars,
      prefix
    });

    if (mode === "vector") {
      return vectorHits;
    }

    const bm25Hits = this.bm25.search(trimmed, {
      topK: Math.max(topK * 4, 24),
      pathPrefix: options.pathPrefix,
      maxSnippetChars
    });

    return this.fuseWithRrf(bm25Hits, vectorHits, topK);
  }

  private async searchVector(
    query: string,
    params: {
      chunks: readonly RagChunk[];
      topK: number;
      maxSnippetChars: number;
      prefix?: string | undefined;
    }
  ): Promise<RagSearchHit[]> {
    const queryVec = await this.embedder.embed(query);
    const scored: RagSearchHit[] = [];

    for (let i = 0; i < params.chunks.length; i++) {
      const chunk = params.chunks[i]!;
      if (params.prefix && !chunk.path.startsWith(params.prefix)) {
        continue;
      }
      const vec = this.chunkVectors[i];
      if (!vec) {
        continue;
      }
      const sim = cosineSimilarity(queryVec, vec);
      if (sim <= 0.05) {
        continue;
      }
      const snippet =
        chunk.text.length > params.maxSnippetChars
          ? `${chunk.text.slice(0, params.maxSnippetChars)}\n...`
          : chunk.text;
      scored.push({
        path: chunk.path,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        score: Number(sim.toFixed(4)),
        snippet,
        matchedTerms: ["~semantic"]
      });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, params.topK);
  }

  private fuseWithRrf(
    bm25Hits: readonly RagSearchHit[],
    vectorHits: readonly RagSearchHit[],
    topK: number
  ): RagSearchHit[] {
    interface FusedEntry {
      hit: RagSearchHit;
      rrfScore: number;
    }

    const keyOf = (hit: RagSearchHit): string => `${hit.path}:${hit.startLine}:${hit.endLine}`;
    const map = new Map<string, FusedEntry>();

    bm25Hits.forEach((hit, idx) => {
      const key = keyOf(hit);
      const contrib = this.bm25Weight / (this.rrfK + idx + 1);
      map.set(key, { hit, rrfScore: contrib });
    });

    vectorHits.forEach((hit, idx) => {
      const key = keyOf(hit);
      const contrib = this.vectorWeight / (this.rrfK + idx + 1);
      const existing = map.get(key);
      if (existing) {
        existing.rrfScore += contrib;
      } else {
        map.set(key, { hit, rrfScore: contrib });
      }
    });

    return Array.from(map.values())
      .sort((a, b) => b.rrfScore - a.rrfScore)
      .slice(0, topK)
      .map((entry) => ({
        ...entry.hit,
        score: Number(entry.rrfScore.toFixed(6))
      }));
  }
}
