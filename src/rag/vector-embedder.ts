/**
 * LinCode - 零依赖向量嵌入与余弦相似度工具
 *
 * 提供可插拔的 TextEmbedder 契约，以及内置的特征哈希向量器 (FeatureHashEmbedder)：
 * 结合词元 (token) 与字符 3-gram，在无外部 Embedding API 时也能捕获形态相似与模糊子串匹配。
 */

import { tokenizeForRag } from "./bm25-index.ts";

export interface TextEmbedder {
  readonly dimension: number;
  embed(text: string): Promise<Float32Array> | Float32Array;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function normalizeVector(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq <= 0) {
    return vec;
  }
  const norm = Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i++) {
    vec[i] = vec[i]! / norm;
  }
  return vec;
}

/**
 * 基于 Signed Feature Hashing 的局部语义向量器（L2 归一化）。
 * 使用双哈希（bucket + sign）减少碰撞偏差。
 */
export class FeatureHashEmbedder implements TextEmbedder {
  readonly dimension: number;

  constructor(dimension = 256) {
    this.dimension = Math.max(32, Math.floor(dimension));
  }

  embed(text: string): Float32Array {
    const vec = new Float32Array(this.dimension);
    const trimmed = text.trim();
    if (!trimmed) {
      return vec;
    }

    const accumulate = (feature: string, weight: number): void => {
      const h = fnv1a32(feature);
      const bucket = h % this.dimension;
      const sign = (h & 0x80000000) === 0 ? 1 : -1;
      vec[bucket] = vec[bucket]! + sign * weight;
    };

    // 1) 代码/中英分词特征（较高权重）
    for (const token of tokenizeForRag(trimmed)) {
      accumulate(`t:${token}`, 1.5);
    }

    // 2) 字符 3-gram 特征（捕获词形变化、拼写近似与子串）
    const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
    if (normalized.length >= 3) {
      for (let i = 0; i <= normalized.length - 3; i++) {
        accumulate(`g:${normalized.slice(i, i + 3)}`, 1.0);
      }
    } else {
      accumulate(`g:${normalized}`, 1.0);
    }

    return normalizeVector(vec);
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i]! * b[i]!;
  }
  return dot;
}
