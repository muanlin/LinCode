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

  // 多层次艺术线性渐变（Build 模式为紫韵渐变，Plan 模式由 CSS 变量无缝切换为蓝韵渐变）
  const defs = document.createElementNS(ns, "defs");
  const makeGrad = (id, x1, y1, x2, y2, c1Cls, c2Cls) => {
    const g = document.createElementNS(ns, "linearGradient");
    g.setAttribute("id", id);
    g.setAttribute("x1", x1);
    g.setAttribute("y1", y1);
    g.setAttribute("x2", x2);
    g.setAttribute("y2", y2);
    const s1 = document.createElementNS(ns, "stop");
    s1.setAttribute("offset", "0%");
    s1.setAttribute("class", c1Cls);
    const s2 = document.createElementNS(ns, "stop");
    s2.setAttribute("offset", "100%");
    s2.setAttribute("class", c2Cls);
    g.append(s1, s2);
    defs.append(g);
  };
  makeGrad(`${uid}-top`, "0%", "0%", "100%", "100%", "logo-stop-top-1", "logo-stop-top-2");
  makeGrad(`${uid}-corner`, "0%", "0%", "100%", "100%", "logo-stop-corner-1", "logo-stop-corner-2");
  makeGrad(`${uid}-core`, "0%", "0%", "100%", "100%", "logo-stop-core-1", "logo-stop-core-2");
  makeGrad(`${uid}-foot`, "0%", "0%", "100%", "100%", "logo-stop-foot-1", "logo-stop-foot-2");
  svg.append(defs);

  const addPath = (d, gradId) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", `url(#${gradId})`);
    svg.append(p);
  };

  // 模块化 L 几何标志（4 模块分层渐变，保留清晰负空间与微内核方块）
  addPath(
    "M13 10.5C13 9.12 14.12 8 15.5 8H27.5C28.88 8 30 9.12 30 10.5V36.5C30 37.88 28.88 39 27.5 39H23.5C22.12 39 21 37.88 21 36.5V36C21 34.9 20.1 34 19 34H15.5C14.12 34 13 32.88 13 31.5V10.5Z",
    `${uid}-top`
  );
  addPath(
    "M13 37.5C13 36.67 13.67 36 14.5 36H18.5C19.33 36 20 36.67 20 37.5V47C20 48.1 20.9 49 22 49H31.5C32.33 49 33 49.67 33 50.5V54.5C33 55.33 32.33 56 31.5 56H15.5C14.12 56 13 54.88 13 53.5V37.5Z",
    `${uid}-corner`
  );
  const core = document.createElementNS(ns, "rect");
  core.setAttribute("x", "21.8");
  core.setAttribute("y", "40.8");
  core.setAttribute("width", "7");
  core.setAttribute("height", "7");
  core.setAttribute("rx", "1.8");
  core.setAttribute("fill", `url(#${uid}-core)`);
  svg.append(core);

  addPath(
    "M30.5 43.5C30.5 42.12 31.62 41 33 41H49.5C50.88 41 52 42.12 52 43.5V53.5C52 54.88 50.88 56 49.5 56H36.5C35.67 56 35 55.33 35 54.5V50C35 48.9 34.1 48 33 48H32C31.17 48 30.5 47.33 30.5 46.5V43.5Z",
    `${uid}-foot`
  );

  if (isEda) {
    // LinEDA 硬件过孔与走线微标识（复用品牌渐变色系，保持与 LinCode 视觉家族一致）
    const trace = document.createElementNS(ns, "path");
    trace.setAttribute("d", "M34 22H44L49 27V33");
    trace.setAttribute("stroke", `url(#${uid}-corner)`);
    trace.setAttribute("stroke-width", "3.2");
    trace.setAttribute("stroke-linecap", "round");
    trace.setAttribute("stroke-linejoin", "round");
    svg.append(trace);

    const padOuter = document.createElementNS(ns, "circle");
    padOuter.setAttribute("cx", "49");
    padOuter.setAttribute("cy", "15");
    padOuter.setAttribute("r", "5.5");
    padOuter.setAttribute("fill", `url(#${uid}-core)`);
    svg.append(padOuter);

    const padHole = document.createElementNS(ns, "circle");
    padHole.setAttribute("cx", "49");
    padHole.setAttribute("cy", "15");
    padHole.setAttribute("r", "2.3");
    padHole.setAttribute("fill", "var(--bg-base, #18181b)");
    svg.append(padHole);

    const via2 = document.createElementNS(ns, "circle");
    via2.setAttribute("cx", "49");
    via2.setAttribute("cy", "34.5");
    via2.setAttribute("r", "3.2");
    via2.setAttribute("fill", `url(#${uid}-foot)`);
    svg.append(via2);
  }

  return svg;
}

export function createLinCodeWordmarkSvg(className, brandName = "LinCode") {
  const ns = "http://www.w3.org/2000/svg";
  const label = brandName || "LinCode";
  const isEda = label === "LinEDA";
  if (label !== "LinCode" && !isEda) {
    return el("span", className || "lincode-wordmark", label);
  }
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", isEda ? "0 0 156 40" : "0 0 164 40");
  svg.setAttribute("class", className || "lincode-wordmark");
  svg.setAttribute("fill", "none");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);

  const g = document.createElementNS(ns, "g");
  g.setAttribute("stroke", "currentColor");
  g.setAttribute("stroke-width", "4.2");
  g.setAttribute("stroke-linecap", "round");
  g.setAttribute("stroke-linejoin", "round");

  const addPath = (d) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    g.append(p);
  };
  const addCircle = (cx, cy, r, parent = g, fill = null) => {
    const c = document.createElementNS(ns, "circle");
    c.setAttribute("cx", String(cx));
    c.setAttribute("cy", String(cy));
    c.setAttribute("r", String(r));
    if (fill) c.setAttribute("fill", fill);
    parent.append(c);
  };

  // 几何圆润笔画字标：共用 L i n 前缀
  addPath("M9 8v23h13");
  addPath("M32 17v14");
  addPath("M43 31V17m0 5.5c0-4 2.8-6 6.8-6s6.7 2.2 6.7 6.5V31");

  if (isEda) {
    // E D A（与 LinCode 同笔画粗细与圆角风格）
    addPath("M83 8H69v23h14M69 19.5h11.5");
    addPath("M94 8v23h6.5c6.8 0 11.5-4.7 11.5-11.5S107.3 8 100.5 8H94Z");
    addPath("M122 31l10-23 10 23M125.5 23.5h13");
  } else {
    addPath("M84 12.2A11 11 0 1 0 84 26.8");
    addCircle(99.5, 24, 7);
    addCircle(122.5, 24, 7);
    addPath("M129.5 8v23");
    addPath("M140.5 23.8h13.5c0-4.2-3-6.8-6.8-6.8a7 7 0 1 0 5.4 11.4");
  }
  svg.append(g);

  // i 上方的几何品牌点（随 Build 紫 / Plan 蓝呼应）
  const dot = document.createElementNS(ns, "circle");
  dot.setAttribute("cx", "32");
  dot.setAttribute("cy", "9.5");
  dot.setAttribute("r", "2.7");
  dot.setAttribute("class", "wordmark-accent-dot");
  svg.append(dot);

  return svg;
}

function appendInlineFormatted(parent, text) {
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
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

function appendTextBlock(container, text) {
  const lines = text.split("\n");
  let listEl = null;
  let listTag = "";
  let quoteLines = [];
  let paraLines = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    const p = el("p", "md-p");
    appendInlineFormatted(p, paraLines.join("\n"));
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
    appendInlineFormatted(q, quoteLines.join("\n"));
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
        appendInlineFormatted(th, h);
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
          appendInlineFormatted(td, rowCells[c] ?? "");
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
      appendInlineFormatted(h, headingMatch[2]);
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
      appendInlineFormatted(li, (ulMatch ?? olMatch)[1]);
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

export function renderSafeMarkdown(container, text) {
  container.replaceChildren();
  container.classList.add("md-body");
  if (!text) return;

  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      appendTextBlock(container, text.slice(lastIndex, match.index));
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
    appendTextBlock(container, text.slice(lastIndex));
  }
}
