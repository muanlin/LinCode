/**
 * LinCode - 通配符匹配 (glob-match)
 *
 * 供权限规则等配置使用，语义与常见 shell 通配一致：
 * - `*` 匹配单层内任意字符（不含路径分隔符）
 * - `**` 匹配任意层级；两个星号后接斜杠时可匹配零个或多个目录
 * - `?` 匹配单个字符（不含路径分隔符）
 * 其余字符按字面量匹配，比较前统一把反斜杠视为正斜杠。
 */

const REGEX_SPECIAL = new RegExp("[.*+?^" + "$" + "{}()|\\[\\]\\\\]", "g");

function escapeRegex(text: string): string {
  return text.replace(REGEX_SPECIAL, "\\$&");
}

function compileGlob(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/");
  let regex = "";
  for (let index = 0; index < normalized.length; ) {
    const char = normalized[index]!;
    if (char === "*") {
      const double = normalized[index + 1] === "*";
      if (double) {
        index += 2;
        if (normalized[index] === "/") {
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
    regex += escapeRegex(char);
    index += 1;
  }
  return new RegExp(`^${regex}$`);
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
