/**
 * LinCode - 路径纠错建议 (path-suggest)
 *
 * 模型给出的路径不存在时，在同目录下寻找名称相近的条目作为建议，
 * 帮助模型一次改正拼写或大小写错误，而不是反复猜测。
 */

import { readdir } from "node:fs/promises";
import { resolveSafeExistingPath } from "../core/shared/path-guard.ts";

const MAX_SCAN_ENTRIES = 500;
const MAX_DISTANCE = 2;

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[b.length]!;
}

/**
 * 返回与不存在的路径最相近的若干工作区相对路径（最多 3 个）；无法给出建议时返回 undefined。
 */
export async function suggestNearbyPaths(rootDir: string, rawPath: string): Promise<string | undefined> {
  const normalized = rawPath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const parent = normalized.slice(0, Math.max(0, normalized.lastIndexOf("/"))) || ".";
  if (base === "" || base === "." || base === "..") {
    return undefined;
  }
  let parentDir: string;
  try {
    parentDir = await resolveSafeExistingPath(rootDir, parent);
  } catch {
    return undefined;
  }
  let entries: string[];
  try {
    entries = (await readdir(parentDir)).slice(0, MAX_SCAN_ENTRIES);
  } catch {
    return undefined;
  }
  const lowerBase = base.toLowerCase();
  const scored: { name: string; score: number }[] = [];
  for (const name of entries) {
    const lowerName = name.toLowerCase();
    let score: number;
    if (lowerName === lowerBase) {
      score = 0;
    } else if (lowerName.startsWith(lowerBase) || lowerBase.startsWith(lowerName)) {
      score = 1;
    } else {
      const distance = editDistance(lowerBase, lowerName);
      if (distance > MAX_DISTANCE) {
        continue;
      }
      score = 2 + distance;
    }
    scored.push({ name, score });
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  const suggestions = scored.slice(0, 3).map((item) =>
    parent === "." ? item.name : `${parent}/${item.name}`
  );
  return suggestions.length > 0 ? suggestions.join("、") : undefined;
}

/** 生成带建议的错误信息 */
export async function describeMissingPath(rootDir: string, rawPath: string): Promise<string> {
  const suggestion = await suggestNearbyPaths(rootDir, rawPath);
  return suggestion === undefined
    ? `路径不存在: '${rawPath}'（可用 list_files 查看目录内容）`
    : `路径不存在: '${rawPath}'。你是不是想找: ${suggestion}？`;
}
