/**
 * LinCode - 零依赖 SemVer 2.0.0 版本解析与比较工具
 *
 * 位于 core/shared 层，不依赖任何业务或运行时模块，供更新探测与版本比较复用。
 */

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly raw: string;
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const NUMERIC_ID_RE = /^\d+$/;

/**
 * 解析 SemVer 字符串（允许可选前缀 `v` / `V`），格式非法时返回 undefined。
 */
export function parseSemver(raw: string): ParsedSemver | undefined {
  const trimmed = raw.trim();
  const normalized = trimmed.startsWith("V") ? `v${trimmed.slice(1)}` : trimmed;
  const match = SEMVER_RE.exec(normalized);
  if (!match) {
    return undefined;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }

  const prerelease = match[4] ? match[4].split(".") : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    raw: trimmed
  };
}

function comparePrereleaseIdentifiers(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 0;
  }
  // 正式版 > 同核心版本的预发布版
  if (a.length === 0) {
    return 1;
  }
  if (b.length === 0) {
    return -1;
  }

  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const idA = a[i];
    const idB = b[i];
    if (idA === undefined) {
      return -1;
    }
    if (idB === undefined) {
      return 1;
    }
    if (idA === idB) {
      continue;
    }
    const numA = NUMERIC_ID_RE.test(idA);
    const numB = NUMERIC_ID_RE.test(idB);
    if (numA && numB) {
      const diff = Number(idA) - Number(idB);
      if (diff !== 0) {
        return diff < 0 ? -1 : 1;
      }
    } else if (numA !== numB) {
      // SemVer 规范：纯数字标识符优先级低于非数字标识符
      return numA ? -1 : 1;
    } else {
      return idA < idB ? -1 : 1;
    }
  }
  return 0;
}

/**
 * 按 SemVer 2.0.0 规则比较两个版本，返回 -1（a < b）、0（a === b）或 1（a > b）。
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`非法 SemVer 版本号比较: '${a}' vs '${b}'`);
  }
  if (pa.major !== pb.major) {
    return pa.major < pb.major ? -1 : 1;
  }
  if (pa.minor !== pb.minor) {
    return pa.minor < pb.minor ? -1 : 1;
  }
  if (pa.patch !== pb.patch) {
    return pa.patch < pb.patch ? -1 : 1;
  }
  return comparePrereleaseIdentifiers(pa.prerelease, pb.prerelease);
}
