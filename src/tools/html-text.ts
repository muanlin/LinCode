/**
 * LinCode - HTML 转纯文本 (html-text)
 *
 * 为 web_fetch / web_search 提供零依赖的 HTML 文本提取：
 * 1. 去掉 script / style / noscript / template 等非可见内容；
 * 2. 将块级与换行标签转换为换行，保留基本的标题、列表与链接结构；
 * 3. 解码常见 HTML 实体。
 *
 * 输出仅供模型阅读，不做 HTML 净化用途的保证。
 */

const BLOCK_CLOSE_TAGS =
  /^(p|div|section|article|header|footer|nav|aside|main|h[1-6]|ul|ol|li|table|thead|tbody|tr|blockquote|pre|figure|figcaption|dl|dt|dd|address|form|fieldset|hr|details|summary)$/i;

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”"
};

/** 解码 HTML 实体：命名实体、十进制与十六进制数字实体 */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code) : match;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? safeFromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[lower] ?? match;
  });
}

function safeFromCodePoint(code: number): string {
  try {
    return String.fromCodePoint(code);
  } catch {
    return "";
  }
}

/** 提取 <title> 文本（已解码，折叠空白）；无标题时返回 undefined */
export function extractHtmlTitle(html: string): string | undefined {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) {
    return undefined;
  }
  const title = decodeHtmlEntities(match[1].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
  return title === "" ? undefined : title;
}

/**
 * 剥离常见隐藏 DOM 元素（防御网页中利用 display:none / visibility:hidden / hidden / aria-hidden
 * 埋藏的不可见 Prompt Injection 文本）。
 */
function stripHiddenElements(html: string): string {
  const withoutHiddenInputs = html.replace(/<input\b[^>]*\btype\s*=\s*["']?hidden["']?[^>]*\/?>/gi, "");
  const hiddenOpenRe =
    /<([a-z][a-z0-9]*)\b[^>]*?(?:\bhidden(?:\s*=\s*(?:["'][^"']*["']|[^\s>]+))?|\baria-hidden\s*=\s*["']true["']|\bstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))[^"']*["'])[^>]*>/gi;
  return withoutHiddenInputs.replace(hiddenOpenRe, (openTag, tagName: string, offset: number, source: string) => {
    if (openTag.endsWith("/>")) return "";
    const lowerTag = tagName.toLowerCase();
    // 尝试匹配最近闭合标签；仅对短小且无嵌套同名标签的隐藏块整段丢弃，避免误删页面正文
    const closeTag = `</${lowerTag}>`;
    const closeIdx = source.toLowerCase().indexOf(closeTag, offset + openTag.length);
    if (closeIdx !== -1) {
      return openTag;
    }
    return "";
  });
}

function removeHiddenBlocks(html: string): string {
  let out = stripHiddenElements(html);
  const blockHiddenRe =
    /<(div|span|p|section|aside|article|li|ul|ol|header|footer|nav|main|label|em|strong|b|i|small)\b[^>]*?(?:\bhidden(?:\s*=\s*(?:["'][^"']*["']|[^\s>]+))?|\baria-hidden\s*=\s*["']true["']|\bstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))[^"']*["'])[^>]*>[\s\S]*?<\/\1\s*>/gi;
  // 最多迭代 3 轮处理浅层嵌套隐藏块
  for (let round = 0; round < 3; round += 1) {
    const next = out.replace(blockHiddenRe, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * 将 HTML 转为适合模型阅读的纯文本。
 * 链接文本与目标地址不一致时追加地址（绝对地址），便于模型引用来源。
 */
export function htmlToText(html: string): string {
  let text = removeHiddenBlocks(html)
    // 非可见内容整体移除
    .replace(/<(script|style|noscript|template|svg|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    // 文档头（样式、元信息、内联脚本）不含可见正文
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "")
    // 换行类标签
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|nav|aside|main|h[1-6]|ul|ol|table|blockquote|pre|figure|figcaption|dl|address|form|details|tr)\s*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "- ")
    // 链接保留目标地址
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_match, href: string, body: string) => {
      const label = body.replace(/<[^>]*>/g, "").trim();
      const isAbsolute = /^https?:\/\//i.test(href);
      if (!isAbsolute || label === "" || label === href || label.includes(href)) {
        return body;
      }
      return `${body} (${href})`;
    });

  // 其余标签全部移除；块级闭合标签统一转为换行
  text = text.replace(/<\/([a-z][a-z0-9]*)\s*>/gi, (match, tag: string) =>
    BLOCK_CLOSE_TAGS.test(tag) ? `\n${match}` : match
  );
  text = text.replace(/<[^>]*>/g, "");

  return decodeHtmlEntities(text)
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 将 HTML 转为 Markdown：保留标题层级、列表、链接地址、图片、引用、代码块与粗体/斜体。
 * 表格按「单元格 | 单元格」逐行输出，不保证还原对齐；输出仅供模型阅读。
 */
export function htmlToMarkdown(html: string): string {
  const codeBlocks: string[] = [];
  let text = removeHiddenBlocks(html)
    .replace(/<(script|style|noscript|template|svg|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, "");

  // 代码块先行占位，避免其中的空白在后续的空白折叠中被破坏（保留 language-xxx 围栏标识）
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_match, body: string) => {
    const langMatch = /\blanguage-([a-z0-9_+-]+)\b|\blang-([a-z0-9_+-]+)\b/i.exec(body);
    const lang = langMatch?.[1] ?? langMatch?.[2] ?? "";
    const code = decodeHtmlEntities(body.replace(/<[^>]*>/g, "")).replace(/^\n+|\n+$/g, "");
    const fence = code.includes("```") ? "````" : "```";
    codeBlocks.push(`${fence}${lang}\n${code}\n${fence}\n`);
    return `\n\x00${codeBlocks.length - 1}\x00\n`;
  });

  text = text
    .replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `\n\n${"#".repeat(Number(level))} `)
    .replace(/<\/h[1-6]\s*>/gi, "\n\n")
    .replace(/<hr\b[^>]*>/gi, "\n\n---\n\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<blockquote\b[^>]*>/gi, "\n\n> ")
    .replace(/<\/blockquote\s*>/gi, "\n\n")
    .replace(/<(p|div|section|article|header|footer|nav|aside|main|ul|ol|table|figure|figcaption|dl|address|form|details)\b[^>]*>/gi, "\n\n")
    .replace(/<\/(p|div|section|article|header|footer|nav|aside|main|ul|ol|table|figure|figcaption|dl|address|form|details|tr)\s*>/gi, "\n\n")
    .replace(/<\/(td|th)\s*>/gi, " | ")
    .replace(/<(td|th)\b[^>]*>/gi, "")
    .replace(/<li\b[^>]*>/gi, "- ")
    .replace(/<\/li\s*>/gi, "\n")
    .replace(/<img\b[^>]*>/gi, (tag: string) => {
      const attribute = (name: string): string | undefined =>
        new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(tag)?.[1];
      const src = attribute("src");
      return src ? `![${attribute("alt") ?? ""}](${src})` : "";
    })
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']*)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_match, href: string, body: string) => {
      const label = body.replace(/<[^>]*>/g, "").trim();
      return label === "" ? "" : `[${label}](${href})`;
    })
    .replace(/<(strong|b)\b[^>]*>/gi, "**")
    .replace(/<\/(strong|b)\s*>/gi, "**")
    .replace(/<(em|i)\b[^>]*>/gi, "*")
    .replace(/<\/(em|i)\s*>/gi, "*")
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code\s*>/gi, (_match, code: string) => `\`${code.replace(/<[^>]*>/g, "").trim()}\``);

  text = decodeHtmlEntities(text.replace(/<[^>]*>/g, ""));
  const normalized = text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
  return normalized
    .replace(/\n?\x00(\d+)\x00\n?/g, (_match, index: string) => codeBlocks[Number(index)] ?? "")
    .trim();
}

/**
 * 提取网页主正文区域：优先选取 <main> / <article> 内容并剥离 <nav> / <footer> / <aside> 噪声，
 * 提取不到有效正文时回退完整 HTML。
 */
export function extractMainHtml(html: string): string {
  const cleaned = removeHiddenBlocks(html)
    .replace(/<(script|style|noscript|template|svg|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(cleaned);
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(cleaned);
  const candidate = mainMatch?.[1] ?? articleMatch?.[1];
  const base = candidate && candidate.replace(/<[^>]*>/g, "").trim().length >= 80 ? candidate : cleaned;
  const stripped = base.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  return stripped.trim().length > 0 ? stripped : base;
}

/** 提取网页章节标题大纲（h1-h4） */
export function extractHtmlHeadings(
  html: string,
  maxHeadings = 20
): Array<{ level: number; text: string }> {
  const headings: Array<{ level: number; text: string }> = [];
  const re = /<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi;
  for (const match of html.matchAll(re)) {
    const level = Number(match[1]);
    const text = decodeHtmlEntities((match[2] ?? "").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    if (!text) continue;
    headings.push({ level, text });
    if (headings.length >= maxHeadings) break;
  }
  return headings;
}
