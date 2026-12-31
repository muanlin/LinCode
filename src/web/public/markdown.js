/**
 * LinCode Web UI 安全 DOM 工具、Logo 与零 innerHTML Markdown 渲染
 */

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function showToast(message, kind = "ok", action = null) {
  const container = $("toast-container");
  if (!container) return;
  const item = el("div", `toast ${kind}`);
  item.append(el("span", "toast-text", message));
  if (action && typeof action.label === "string" && typeof action.onClick === "function") {
    const btn = el("button", "toast-action-btn", action.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      item.remove();
      void action.onClick();
    });
    item.append(btn);
  }
  container.append(item);
  setTimeout(() => item.remove(), action ? 4800 : 2600);
}

export async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => {
        btn.textContent = prev;
      }, 1200);
    }
    showToast("已复制到剪贴板", "ok");
  } catch {
    showToast("复制失败，请手动选中文本", "error");
  }
}

export function renderDiffLinesInto(pre, lines) {
  pre.replaceChildren();
  for (const line of lines) {
    let cls = "dl-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls = "dl-line dl-add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls = "dl-line dl-del";
    else if (line.startsWith("@@")) cls = "dl-line dl-hunk";
    pre.append(el("span", cls, line));
  }
}

let logoGradientCounter = 0;

export function createLinCodeLogoSvg(className, brandName = "LinCode") {
  const ns = "http://www.w3.org/2000/svg";
  const uid = `lc-lg-${++logoGradientCounter}`;
  const isEda = brandName === "LinEDA";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 64 64");
  svg.setAttribute("class", className || "lincode-logo");
  svg.setAttribute("fill", "none");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", brandName || "LinCode");

  // 45° 对角品牌线性渐变（Build 模式为紫韵渐变，Plan 模式由 CSS 变量无缝切换为蓝韵渐变）
  const defs = document.createElementNS(ns, "defs");
  const grad = document.createElementNS(ns, "linearGradient");
  const gradId = `${uid}-brand`;
  grad.setAttribute("id", gradId);
  grad.setAttribute("gradientUnits", "userSpaceOnUse");
  grad.setAttribute("x1", "0");
  grad.setAttribute("y1", "0");
  grad.setAttribute("x2", "64");
  grad.setAttribute("y2", "64");
  const s1 = document.createElementNS(ns, "stop");
  s1.setAttribute("offset", "0%");
  s1.setAttribute("class", "logo-stop-1");
  const s2 = document.createElementNS(ns, "stop");
  s2.setAttribute("offset", "100%");
  s2.setAttribute("class", "logo-stop-2");
  grad.append(s1, s2);
  defs.append(grad);
  svg.append(defs);

  const group = document.createElementNS(ns, "g");
  group.setAttribute("fill", `url(#${gradId})`);

  const addPath = (d) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    group.append(p);
  };

  if (isEda) {
    group.setAttribute("transform", "translate(-0.1474 -1.2004) scale(1.0211)");
    addPath("M9.9863 19.5808 Q9.9863 18.6808 10.6227 18.0444 L19.8993 8.7678 Q21.667 7 21.667 9.5 L21.667 41.4066 Q21.667 42.3066 21.0306 42.943 L11.754 52.2195 Q9.9863 53.9873 9.9863 51.4873 Z");
    addPath("M28.2209 30.8887 Q28.2209 29.9387 28.8906 29.2649 L36.0608 22.0501 Q36.7304 21.3763 37.6804 21.3763 L44.7128 21.3763 Q45.6628 21.3763 45.6628 22.3263 L45.6628 29.0944 Q45.6628 30.0444 44.9931 30.7182 L37.5587 38.1973 Q36.889 38.871 35.939 38.871 L29.1709 38.871 Q28.2209 38.871 28.2209 37.921 Z");
    addPath("M16.5032 57 Q14.0032 57 15.7669 55.2282 L24.9433 46.0099 Q25.5782 45.3721 26.4782 45.3721 L51.5137 45.3721 Q54.0137 45.3721 52.2664 47.1601 L43.2791 56.3563 Q42.6501 57 41.7501 57 Z");
  } else {
    addPath("M18.6716 8.1408 Q19.2951 7 20.5951 7 L35.1885 7 Q35.6885 7 35.4448 7.4366 L23.1099 29.5368 Q22.5738 30.4973 23.1156 31.4546 L30.5242 44.543 Q30.7705 44.9781 30.2705 44.9781 L17.8628 44.9781 Q16.5628 44.9781 15.8187 43.9122 L7.2836 31.6862 Q6.4536 30.4973 7.1489 29.2249 Z");
    addPath("M45.3284 55.8592 Q44.7049 57 43.4049 57 L28.8115 57 Q28.3115 57 28.5552 56.5634 L40.8901 34.4632 Q41.4262 33.5027 40.8844 32.5454 L33.4758 19.457 Q33.2295 19.0219 33.7295 19.0219 L46.1372 19.0219 Q47.4372 19.0219 48.1813 20.0878 L56.7164 32.3138 Q57.5464 33.5027 56.8511 34.7751 Z");
  }

  svg.append(group);
  return svg;
}

export function createLinCodeWordmarkSvg(className, brandName = "LinCode") {
  const label = (brandName || "LinCode").trim() || "LinCode";
  const wrap = el("span", `brand-wordmark ${className || "lincode-wordmark"}`);
  wrap.setAttribute("aria-label", label);
  const idx = label.indexOf("i");
  if (idx !== -1) {
    if (idx > 0) wrap.append(document.createTextNode(label.slice(0, idx)));
    const iWrap = el("span", "wm-i");
    iWrap.setAttribute("aria-hidden", "true");
    iWrap.append(document.createTextNode("\u0131"), el("span", "wordmark-accent-dot"));
    wrap.append(iWrap);
    if (idx + 1 < label.length) wrap.append(document.createTextNode(label.slice(idx + 1)));
  } else {
    wrap.textContent = label;
  }
  return wrap;
}

function appendInlineFormatted(parent, text, options = {}) {
  const repo = typeof options?.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(options.repo)
    ? options.repo
    : "";
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)|(?<![\w/])#\d+)/g;
  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      parent.append(el("code", "md-code-inline", raw.slice(1, -1)));
    } else if (raw.startsWith("**")) {
      parent.append(el("strong", "", raw.slice(2, -2)));
    } else if (raw.startsWith("[")) {
      const linkMatch = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(raw);
      if (linkMatch && /^https?:\/\//i.test(linkMatch[2])) {
        const a = document.createElement("a");
        a.className = "md-link";
        a.href = linkMatch[2];
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = linkMatch[1];
        parent.append(a);
      } else {
        parent.append(document.createTextNode(raw));
      }
    } else if (raw.startsWith("#") && /^#\d+$/.test(raw)) {
      if (repo) {
        const a = document.createElement("a");
        a.className = "md-link md-issue-link";
        a.href = `https://github.com/${repo}/issues/${raw.slice(1)}`;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = raw;
        parent.append(a);
      } else {
        parent.append(document.createTextNode(raw));
      }
    } else {
      parent.append(el("em", "", raw.slice(1, -1)));
    }
    lastIndex = tokenRe.lastIndex;
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

function splitTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line) {
  const cells = splitTableCells(line);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function appendTextBlock(container, text, options = {}) {
  const lines = text.split("\n");
  let listEl = null;
  let listTag = "";
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const p = el("p", "md-p");
    appendInlineFormatted(p, paraLines.join("\n"), options);
    container.append(p);
    paraLines = [];
  };
  const flushList = () => {
    if (listEl) {
      container.append(listEl);
      listEl = null;
      listTag = "";
    }
  };
  const flushQuote = () => {
    if (quoteLines.length === 0) return;
    const q = el("blockquote", "md-quote");
    appendInlineFormatted(q, quoteLines.join("\n"), options);
    container.append(q);
    quoteLines = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      flushPara();
      flushList();
      flushQuote();
      const headers = splitTableCells(line);
      const wrap = el("div", "md-table-wrap");
      const table = el("table", "md-table");
      const thead = el("thead");
      const hr = el("tr");
      for (const h of headers) {
        const th = el("th");
        appendInlineFormatted(th, h, options);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      const tbody = el("tbody");
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
        const rowCells = splitTableCells(lines[i]);
        const tr = el("tr");
        for (let c = 0; c < headers.length; c++) {
          const td = el("td");
          appendInlineFormatted(td, rowCells[c] ?? "", options);
          tr.append(td);
        }
        tbody.append(tr);
        i++;
      }
      i -= 1;
      table.append(tbody);
      wrap.append(table);
      container.append(wrap);
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      flushQuote();
      const level = Math.min(3, headingMatch[1].length);
      const h = el("div", `md-h md-h${level}`);
      appendInlineFormatted(h, headingMatch[2], options);
      container.append(h);
      continue;
    }

    const quoteMatch = /^\s*>\s?(.*)$/.exec(line);
    if (quoteMatch) {
      flushPara();
      flushList();
      quoteLines.push(quoteMatch[1]);
      continue;
    }
    flushQuote();

    const ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (ulMatch || olMatch) {
      flushPara();
      const nextTag = olMatch ? "ol" : "ul";
      if (!listEl || listTag !== nextTag) {
        flushList();
        listTag = nextTag;
        listEl = el(nextTag, nextTag === "ol" ? "md-ol" : "md-ul");
      }
      const li = el("li");
      appendInlineFormatted(li, (ulMatch ?? olMatch)[1], options);
      listEl.append(li);
      continue;
    }

    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }

    flushList();
    paraLines.push(line);
  }
  flushPara();
  flushList();
  flushQuote();
}

export function renderSafeMarkdown(container, text, options = {}) {
  container.replaceChildren();
  container.classList.add("md-body");
  if (!text) return;

  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendTextBlock(container, text.slice(lastIndex, match.index), options);
    }
    const lang = match[1].trim() || "text";
    const codeText = match[2].replace(/\n$/, "");
    const block = el("div", "md-code-block");
    const head = el("div", "md-code-head");
    head.append(el("span", "", lang));
    const copyBtn = el("button", "tui-btn small", "复制");
    copyBtn.addEventListener("click", () => copyText(codeText, copyBtn));
    head.append(copyBtn);
    block.append(head);
    block.append(el("pre", "md-code-pre", codeText));
    container.append(block);
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < text.length) {
    appendTextBlock(container, text.slice(lastIndex), options);
  }
}

export function makeSvgPaths(paths, size = 14) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}
