/**
 * LinCode - 通配符匹配 (glob-match)
 *
 * 供权限规则等配置使用，语义与常见 shell 通配一致：
 * - `*` 匹配单层内任意字符（不含路径分隔符）
 * - `**` 匹配任意层级；两个星号后接斜杠时可匹配零个或多个目录
 * - `?` 匹配单个字符（不含路径分隔符）
 * - `{a,b}` 匹配多个候选分支（支持嵌套）
 * - `[abc]` / `[a-z]` / `[!abc]` 匹配字符类
 * 其余字符按字面量匹配，比较前统一把反斜杠视为正斜杠。
 */

const REGEX_SPECIAL = new RegExp("[.*+?^" + "$" + "{}()|\\[\\]\\\\]", "g");

function escapeRegex(text: string): string {
  return text.replace(REGEX_SPECIAL, "\\$&");
}

function findClosing(pattern: string, start: number, open: string, close: string): number {
  let depth = 0;
  for (let index = start; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function splitTopLevel(inner: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of inner) {
    if (char === "{") depth += 1;
    if (char === "}") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  parts.push(current);
  return parts;
}

function globToRegexSource(pattern: string): string {
  let regex = "";
  for (let index = 0; index < pattern.length; ) {
    const char = pattern[index]!;
    if (char === "*") {
      const double = pattern[index + 1] === "*";
      if (double) {
        index += 2;
        if (pattern[index] === "/") {
          index += 1;
          // `**/` 可匹配零个目录，因此 `**/a.ts` 也命中 `a.ts`
          regex += "(?:.*/)?";
        } else {
          regex += ".*";
        }
      } else {
        index += 1;
        regex += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      regex += "[^/]";
      index += 1;
      continue;
    }
    if (char === "{") {
      const close = findClosing(pattern, index, "{", "}");
      if (close !== -1) {
        const parts = splitTopLevel(pattern.slice(index + 1, close));
        if (parts.length > 1) {
          regex += `(?:${parts.map((part) => globToRegexSource(part)).join("|")})`;
          index = close + 1;
          continue;
        }
      }
    }
    if (char === "[") {
      const close = findClosing(pattern, index, "[", "]");
      if (close !== -1 && close > index + 1) {
        let inner = pattern.slice(index + 1, close);
        if (inner.startsWith("!")) {
          inner = `^${inner.slice(1)}`;
        }
        inner = inner.replace(/\\/g, "\\\\").replace(/\]/g, "\\]");
        regex += `[${inner}]`;
        index = close + 1;
        continue;
      }
    }
    regex += escapeRegex(char);
    index += 1;
  }
  return regex;
}

function compileGlob(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  return new RegExp(`^${globToRegexSource(normalized)}$`);
}

/** 判断文本是否匹配通配模式；空模式不匹配任何内容 */
export function matchGlob(pattern: string, text: string): boolean {
  if (pattern === "") {
    return false;
  }
  try {
    return compileGlob(pattern).test(text.replace(/\\/g, "/"));
  } catch {
    return false;
  }
}
