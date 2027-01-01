/**
 * LinCode Web UI 对话流与工具语义聚合渲染模块（零 innerHTML 安全渲染）
 */

import {
  annotateToolRetries,
  formatArgsPreview,
  formatToolItemDisplay,
  groupEntriesIntoTurns,
  isToolExpandable,
  parseJsonObject,
  resolveToolDisplay,
  resolveToolVisibility,
  summarizeToolGroup,
  summarizeTurnProcess
} from "./formatters.js";
import { $, el, renderSafeMarkdown, showToast } from "./markdown.js";
import { downloadWorkspaceFile, state } from "./state.js";

const hooks = {
  onSyncViewMode: () => {},
  onRenderSidebar: () => {}
};

export function configureTranscript(config = {}) {
  if (typeof config.onSyncViewMode === "function") {
    hooks.onSyncViewMode = config.onSyncViewMode;
  }
  if (typeof config.onRenderSidebar === "function") {
    hooks.onRenderSidebar = config.onRenderSidebar;
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

function createActionIconSvg(kind, size = 14) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `action-icon action-icon-${kind}`);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const add = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  };

  if (kind === "terminal") {
    add("rect", { x: 3, y: 4, width: 18, height: 16, rx: 2.5 });
    add("path", { d: "m7.5 9.5 3 2.5-3 2.5" });
    add("path", { d: "M12.5 14.5h4" });
  } else if (kind === "edit") {
    add("path", { d: "M12 20h9" });
    add("path", { d: "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" });
  } else if (kind === "search") {
    add("circle", { cx: 11, cy: 11, r: 7 });
    add("path", { d: "m20 20-3.5-3.5" });
  } else if (kind === "agent") {
    add("circle", { cx: 12, cy: 6, r: 2.5 });
    add("circle", { cx: 6, cy: 18, r: 2.5 });
    add("circle", { cx: 18, cy: 18, r: 2.5 });
    add("path", { d: "M10.8 8.2 7.2 15.8" });
    add("path", { d: "M13.2 8.2 16.8 15.8" });
  } else if (kind === "chevron") {
    add("path", { d: "m9 18 6-6-6-6" });
  } else {
    add("path", { d: "M4 21v-7" });
    add("path", { d: "M4 10V3" });
    add("path", { d: "M12 21v-9" });
    add("path", { d: "M12 8V3" });
    add("path", { d: "M20 21v-5" });
    add("path", { d: "M20 12V3" });
    add("path", { d: "M1 14h6" });
    add("path", { d: "M9 8h6" });
    add("path", { d: "M17 16h6" });
  }
  return svg;
}

function buildQuestionSummaryNode(entry) {
  const args = parseJsonObject(entry.rawArguments);
  const qCount = Array.isArray(args?.questions) ? Math.max(1, args.questions.length) : 1;
  const wrap = el("div", "tui-question-summary");
  const icon = document.createElementNS(SVG_NS, "svg");
  icon.setAttribute("class", "q-summary-icon");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("width", "14");
  icon.setAttribute("height", "14");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "1.9");
  icon.setAttribute("stroke-linecap", "round");
  icon.setAttribute("stroke-linejoin", "round");
  icon.setAttribute("aria-hidden", "true");
  const circle = document.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "10");
  const p1 = document.createElementNS(SVG_NS, "path");
  p1.setAttribute("d", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3");
  const p2 = document.createElementNS(SVG_NS, "path");
  p2.setAttribute("d", "M12 17h.01");
  icon.append(circle, p1, p2);

  const head = el("button", "q-summary-toggle");
  head.type = "button";
  head.append(icon);
  if (entry.status === "running") {
    head.append(el("span", "", `正在等待回答 ${qCount} 个问题…`));
    wrap.append(head);
    return wrap;
  }
  const sec = entry.elapsedMs !== undefined ? ` · ${(entry.elapsedMs / 1000).toFixed(1)}s` : "";
  head.append(el("span", "", `已提问 ${qCount} 个问题${sec}`));
  const expandable = isToolExpandable(entry);
  if (expandable) {
    const chev = createActionIconSvg("chevron", 12);
    chev.classList.add("inline-chev");
    if (!entry.collapsed) chev.classList.add("open");
    head.append(chev);
    head.addEventListener("click", () => {
      entry.collapsed = !entry.collapsed;
      renderTranscript();
    });
  }
  wrap.append(head);
  if (expandable && !entry.collapsed && entry.fullOutput) {
    wrap.append(el("div", "q-detail", entry.fullOutput));
  }
  return wrap;
}

function buildCompactToolItem(entry, retryMeta = null) {
  const resolved = resolveToolDisplay(entry);
  const info = formatToolItemDisplay(entry, state.toolMeta);
  const iconKind = info.category === "command"
    ? "terminal"
    : info.category === "edit"
      ? "edit"
      : info.category === "agent"
        ? "agent"
        : info.category === "search"
          ? "search"
          : "tool";

  const item = el("div", `activity-tool-item status-${entry.status || "ok"}`);
  const expandable = isToolExpandable(entry);
  const row = el(expandable ? "button" : "div", `activity-tool-row${expandable ? " clickable" : ""}`);
  if (expandable) row.type = "button";

  const left = el("span", "activity-tool-left");
  left.append(createActionIconSvg(iconKind, 13));
  left.append(el("span", "activity-tool-verb", info.title));
  if (retryMeta && retryMeta.isRetry) {
    const retryText = entry.status === "error"
      ? `第 ${retryMeta.attempt} 次尝试失败`
      : entry.status === "running"
        ? `第 ${retryMeta.attempt} 次重试中`
        : `第 ${retryMeta.attempt} 次重试`;
    left.append(el("span", `activity-tool-retry-badge${entry.status === "error" ? " is-err" : ""}`, retryText));
  }
  if (info.subtitle) {
    const targetSpan = el("span", "activity-tool-target", info.subtitle);
    targetSpan.title = info.subtitle;
    left.append(targetSpan);
  }
  row.append(left);

  const right = el("span", "activity-tool-right");
  if (entry.status === "running") {
    right.append(el("span", "activity-tool-spinner"));
  } else {
    if (entry.elapsedMs !== undefined && entry.elapsedMs >= 100) {
      right.append(el("span", "activity-tool-time", `${(entry.elapsedMs / 1000).toFixed(1)}s`));
    }
    right.append(el("span", `activity-tool-status ${entry.status === "ok" ? "ok" : "err"}`, entry.status === "ok" ? "✓" : "✗"));
    if (expandable) {
      const chev = createActionIconSvg("chevron", 12);
      chev.classList.add("inline-chev");
      if (!entry.collapsed) chev.classList.add("open");
      right.append(chev);
    }
  }
  row.append(right);

  if (expandable) {
    row.addEventListener("click", () => {
      entry.collapsed = !entry.collapsed;
      renderTranscript();
    });
  }
  item.append(row);

  if (entry.status === "running") {
    const progWrap = el("div", `activity-tool-progress${entry.progress ? "" : " hidden"}`);
    if (entry.callId) progWrap.setAttribute("data-tool-progress-call", entry.callId);
    const progText = entry.progress
      ? [entry.progress.stage, entry.progress.message].filter(Boolean).join(" · ")
      : "";
    progWrap.append(el("span", "activity-tool-progress-text", progText));
    if (entry.progress && typeof entry.progress.percent === "number") {
      const bar = el("div", "activity-progress-bar");
      const fill = el("div", "activity-progress-fill");
      fill.style.width = `${Math.max(0, Math.min(100, entry.progress.percent))}%`;
      bar.append(fill);
      progWrap.append(bar);
    }
    item.append(progWrap);
  }

  if (entry.status === "error" && info.summary) {
    item.append(el("div", "activity-tool-err-inline", info.summary));
  }

  if (Array.isArray(info.detailBlocks) && info.detailBlocks.length > 0) {
    for (let bi = 0; bi < info.detailBlocks.length; bi++) {
      const block = info.detailBlocks[bi];
      const blockKey = `${entry.callId || entry.name}:${bi}`;
      const isExpanded = block.defaultCollapsed === false
        ? !state.expandedDetailBlocks.has(`collapsed:${blockKey}`)
        : state.expandedDetailBlocks.has(blockKey);
      const wrap = el("div", "activity-detail-block");
      const toggle = el("button", "activity-detail-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", isExpanded ? "true" : "false");
      const chev = createActionIconSvg("chevron", 11);
      chev.classList.add("inline-chev");
      if (isExpanded) chev.classList.add("open");
      toggle.append(chev, el("span", "", block.label));
      toggle.addEventListener("click", () => {
        if (block.defaultCollapsed === false) {
          const ck = `collapsed:${blockKey}`;
          if (state.expandedDetailBlocks.has(ck)) state.expandedDetailBlocks.delete(ck);
          else state.expandedDetailBlocks.add(ck);
        } else {
          if (state.expandedDetailBlocks.has(blockKey)) state.expandedDetailBlocks.delete(blockKey);
          else state.expandedDetailBlocks.add(blockKey);
        }
        renderTranscript();
      });
      wrap.append(toggle);
      if (isExpanded) {
        wrap.append(el("div", "activity-detail-content", block.content));
      }
      item.append(wrap);
    }
  }

  if (expandable && !entry.collapsed && resolved.expandableText) {
    const out = el("div", "activity-tool-output");
    const lines = resolved.expandableText.replace(/\r\n/g, "\n").split("\n").slice(0, 80);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const lRow = el("div", "tui-tool-line");
      if (entry.status !== "ok") lRow.classList.add("err");
      else if (resolved.colorizeDiff) {
        if (lineText.startsWith("+") && !lineText.startsWith("+++")) lRow.classList.add("add");
        else if (lineText.startsWith("-") && !lineText.startsWith("---")) lRow.classList.add("del");
        else if (lineText.startsWith("@@")) lRow.classList.add("hunk");
      }
      if (resolved.showLineNumbers) {
        lRow.append(el("span", "ln", String(i + 1)));
      }
      lRow.append(el("span", "", lineText || " "));
      out.append(lRow);
    }
    item.append(out);
  }

  return item;
}

function buildQuestionAnswerCard(rawText) {
  const body = rawText.replace(/^#\s*Questions\r?\n+/i, "").trim();
  if (!body) return null;
  const blocks = body.split(/\r?\n\r?\n+/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length === 0) return null;

  const card = el("div", "qa-answer-card");
  const head = el("div", "qa-answer-head");
  head.append(el("span", "qa-answer-badge", "已回答"));
  card.append(head);

  const list = el("div", "qa-answer-list");
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const item = el("div", "qa-answer-item");
    if (lines.length >= 2) {
      item.append(
        el("div", "qa-answer-q", lines[0]),
        el("div", "qa-answer-a", lines.slice(1).join("、"))
      );
    } else {
      item.append(el("div", "qa-answer-a", lines[0]));
    }
    list.append(item);
  }
  card.append(list);
  return card;
}

let programmaticScroll = false;

export function isProgrammaticScroll() {
  return programmaticScroll;
}

export function scrollTimelineToBottom(timeline = $("timeline")) {
  if (!timeline) return;
  programmaticScroll = true;
  timeline.scrollTop = timeline.scrollHeight;
  requestAnimationFrame(() => {
    programmaticScroll = false;
  });
}

function isProcessEntry(entry) {
  if (!entry) return false;
  if (entry.kind === "reasoning" || entry.kind === "thinking") return true;
  if (entry.kind === "tool" && entry.name !== "question") return true;
  return false;
}

function isThinkingOnlyEntry(entry) {
  return Boolean(entry && (entry.kind === "reasoning" || entry.kind === "thinking"));
}

function formatDurationZh(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

function buildThinkingChainGroup(group, isLive) {
  const anchor = group[0];
  const expanded = anchor._thinkingExpanded === true;
  const hasThinkingPlaceholder = group.some((e) => e.kind === "thinking");
  const running = Boolean(isLive || hasThinkingPlaceholder);

  let minStart = Infinity;
  let maxEnd = 0;
  let totalChars = 0;
  for (const item of group) {
    if (item.kind === "reasoning" && typeof item.text === "string") {
      totalChars += item.text.trim().length;
    }
    if (typeof item.startedAt === "number" && item.startedAt < minStart) minStart = item.startedAt;
    if (typeof item.endedAt === "number" && item.endedAt > maxEnd) maxEnd = item.endedAt;
  }
  const elapsedMs = running
    ? (Number.isFinite(minStart) ? Math.max(0, Date.now() - minStart) : 0)
    : (Number.isFinite(minStart) && maxEnd >= minStart ? maxEnd - minStart : 0);

  if (running && !expanded) {
    const liveWrap = el("div", "thinking-only-group running thinking-live-wrap");
    const liveBtn = el("button", "thinking-live-line");
    liveBtn.type = "button";
    liveBtn.append(el("span", "turn-process-label", "正在思考"));
    if (totalChars > 0) {
      liveBtn.append(el("span", "turn-process-meta", `· ${totalChars} 字`));
    }
    const elapsedSpan = el("span", "turn-process-elapsed", elapsedMs >= 1000 ? formatDurationZh(elapsedMs) : "");
    if (Number.isFinite(minStart)) {
      elapsedSpan.setAttribute("data-live-process-timer", "true");
      elapsedSpan.setAttribute("data-turn-start", String(minStart));
    }
    liveBtn.append(elapsedSpan);
    liveBtn.addEventListener("click", () => {
      anchor._thinkingExpanded = true;
      renderTranscript();
    });
    liveWrap.append(liveBtn);
    return liveWrap;
  }

  const wrap = el("div", `thinking-only-group${expanded ? " expanded" : ""}${running ? " running" : ""}`);
  const toggle = el("button", "thinking-inline-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");

  const labelText = running
    ? "正在思考"
    : elapsedMs >= 500
      ? `已思考 ${formatDurationZh(elapsedMs)}`
      : "已思考";
  toggle.append(el("span", "turn-process-label", labelText));
  if (totalChars > 0 && expanded) {
    toggle.append(el("span", "turn-process-meta", `· ${totalChars} 字`));
  }
  const chev = createActionIconSvg("chevron", 12);
  chev.classList.add("inline-chev");
  if (expanded) chev.classList.add("open");
  toggle.append(chev);

  toggle.addEventListener("click", () => {
    anchor._thinkingExpanded = !expanded;
    renderTranscript();
  });
  wrap.append(toggle);

  if (expanded) {
    const scrollWrap = el("div", "thinking-scroll-container");
    const body = el("div", "thinking-scroll-body");
    if (typeof anchor._thinkingScrollTop === "number") {
      requestAnimationFrame(() => {
        if (anchor._thinkingUserScrolled) body.scrollTop = anchor._thinkingScrollTop;
        else if (running) body.scrollTop = body.scrollHeight;
      });
    }
    body.addEventListener("scroll", () => {
      anchor._thinkingScrollTop = body.scrollTop;
      const dist = body.scrollHeight - body.scrollTop - body.clientHeight;
      anchor._thinkingUserScrolled = dist > 20;
    }, { passive: true });

    for (const item of group) {
      if (item.kind === "reasoning" && item.text && item.text.trim()) {
        const rNode = el("div", "turn-process-reasoning", item.text);
        if (item.step !== undefined) rNode.setAttribute("data-reasoning-step", String(item.step));
        body.append(rNode);
      } else if (item.kind === "thinking") {
        body.append(el("div", "turn-process-thinking", "正在思考…"));
      }
    }
    scrollWrap.append(body);
    wrap.append(scrollWrap);
  }
  return wrap;
}

function buildActivityGroupNode(entries, isTailRunning) {
  const tools = entries.filter((e) => e.kind === "tool");
  const reasoningItems = entries.filter((e) => e.kind === "reasoning" && e.text && e.text.trim());
  const firstTool = tools[0];
  const groupId = firstTool?.callId || "";
  const expanded = Boolean(groupId && state.expandedToolGroups.has(groupId));
  const summary = summarizeToolGroup(tools);
  const isRunning = Boolean(summary.runningLabel);

  const wrap = el("div", `activity-group${expanded ? " expanded" : ""}${isRunning ? " running" : ""}`);
  const head = el("button", "activity-summary-btn");
  head.type = "button";
  head.setAttribute("aria-expanded", expanded ? "true" : "false");

  const plumbingTools = tools.filter((t) => resolveToolVisibility(t, state.toolMeta) === "plumbing");
  const mainTools = tools.filter((t) => resolveToolVisibility(t, state.toolMeta) !== "plumbing");
  const runningTool = tools.find((t) => t.status === "running");
  let summaryText = isRunning ? summary.runningLabel : summary.label;
  if (isRunning && runningTool?.progress?.message) {
    const pText = [runningTool.progress.stage, runningTool.progress.message].filter(Boolean).join(" · ");
    summaryText = pText;
  } else if (!isRunning && mainTools.length === 0 && plumbingTools.length > 0) {
    summaryText = `内部准备与检索（${plumbingTools.length} 项）`;
  }

  head.append(createActionIconSvg(summary.icon, 14));
  head.append(el("span", "activity-summary-text", summaryText));
  if (!isRunning && summary.errorCount > 0) {
    head.append(el("span", "activity-summary-err", `· ${summary.errorCount} 项异常`));
  }
  const chev = createActionIconSvg("chevron", 12);
  chev.classList.add("inline-chev");
  if (expanded) chev.classList.add("open");
  head.append(chev);

  head.addEventListener("click", () => {
    if (!groupId) return;
    if (expanded) {
      state.expandedToolGroups.delete(groupId);
      state.collapsedToolGroups.add(groupId);
    } else {
      state.collapsedToolGroups.delete(groupId);
      state.expandedToolGroups.add(groupId);
    }
    renderTranscript();
  });
  wrap.append(head);

  if (expanded) {
    const detail = el("div", "activity-detail-list");
    if (reasoningItems.length > 0) {
      const anchor = reasoningItems[0];
      const rExpanded = anchor._thinkingExpanded === true;
      const totalChars = reasoningItems.reduce((acc, r) => acc + r.text.trim().length, 0);
      const rToggle = el("button", "thinking-inline-toggle activity-sub-thinking");
      rToggle.type = "button";
      rToggle.append(el("span", "", `思考过程 · ${totalChars} 字`));
      const rChev = createActionIconSvg("chevron", 11);
      rChev.classList.add("inline-chev");
      if (rExpanded) rChev.classList.add("open");
      rToggle.append(rChev);
      rToggle.addEventListener("click", () => {
        anchor._thinkingExpanded = !rExpanded;
        renderTranscript();
      });
      detail.append(rToggle);
      if (rExpanded) {
        const rBody = el("div", "activity-sub-reasoning");
        for (const r of reasoningItems) {
          rBody.append(el("div", "turn-process-reasoning", r.text));
        }
        detail.append(rBody);
      }
    }
    for (const item of annotateToolRetries(mainTools)) {
      detail.append(buildCompactToolItem(item.tool, item));
    }
    if (plumbingTools.length > 0) {
      const pKey = `${groupId}:plumbing`;
      const pExpanded = mainTools.length === 0 || state.expandedPlumbingGroups.has(pKey);
      if (mainTools.length > 0) {
        const pToggle = el("button", "activity-plumbing-toggle");
        pToggle.type = "button";
        const pChev = createActionIconSvg("chevron", 11);
        pChev.classList.add("inline-chev");
        if (pExpanded) pChev.classList.add("open");
        pToggle.append(pChev, el("span", "", `内部准备与检索（${plumbingTools.length} 项）`));
        pToggle.addEventListener("click", () => {
          if (state.expandedPlumbingGroups.has(pKey)) state.expandedPlumbingGroups.delete(pKey);
          else state.expandedPlumbingGroups.add(pKey);
          renderTranscript();
        });
        detail.append(pToggle);
      }
      if (pExpanded) {
        for (const tool of plumbingTools) {
          detail.append(buildCompactToolItem(tool));
        }
      }
    }
    wrap.append(detail);
  }

  // 若该段处于运行中且末尾是思考占位/推理（刚跑完工具进入下一步思考），底部补轻柔实时提示
  const lastEntry = entries[entries.length - 1];
  if (isTailRunning && !isRunning && lastEntry && isThinkingOnlyEntry(lastEntry)) {
    const tail = el("div", "thinking-live-line activity-tail-thinking");
    tail.append(el("span", "turn-process-label", "正在思考"));
    wrap.append(tail);
  }

  return wrap;
}

export function renderTurnScrubber() {
  const nav = $("turn-scrubber");
  const timeline = $("timeline");
  if (!nav || !timeline) return;
  const userNodes = timeline.querySelectorAll(".tui-user-entry[data-turn-index]");
  nav.replaceChildren();
  if (userNodes.length < 2) {
    nav.classList.add("hidden");
    return;
  }
  nav.classList.remove("hidden");
  userNodes.forEach((node, idx) => {
    const preview = node.getAttribute("data-turn-preview") || `第 ${idx + 1} 轮`;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "scrubber-tick";
    btn.setAttribute("data-turn-index", String(idx));
    btn.title = preview;
    btn.setAttribute("aria-label", preview);
    btn.append(el("span", "scrubber-bar"));
    btn.addEventListener("click", () => {
      state.userScrolledUp = true;
      node.scrollIntoView({ behavior: "smooth", block: "start" });
      updateJumpLatestPill();
    });
    nav.append(btn);
  });
  syncTurnScrubberActive();
}

export function syncTurnScrubberActive() {
  const nav = $("turn-scrubber");
  const timeline = $("timeline");
  if (!nav || !timeline || nav.classList.contains("hidden")) return;
  const ticks = nav.querySelectorAll(".scrubber-tick");
  const userNodes = timeline.querySelectorAll(".tui-user-entry[data-turn-index]");
  if (ticks.length === 0 || userNodes.length === 0) return;

  const anchorY = timeline.scrollTop + 120;
  let activeIdx = 0;
  for (let i = 0; i < userNodes.length; i++) {
    const n = userNodes[i];
    if (n.offsetTop <= anchorY) activeIdx = i;
  }
  ticks.forEach((t, i) => {
    t.classList.toggle("active", i === activeIdx);
  });
}

function appendProcessSequence(container, entries, isLive) {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (isProcessEntry(entry)) {
      const group = [entry];
      let j = i + 1;
      while (j < entries.length && isProcessEntry(entries[j])) {
        group.push(entries[j]);
        j++;
      }
      const isTail = j >= entries.length;
      const hasTools = group.some((g) => g.kind === "tool");
      if (hasTools) {
        container.append(buildActivityGroupNode(group, Boolean(isLive && isTail)));
      } else {
        container.append(buildThinkingChainGroup(group, Boolean(isLive && isTail)));
      }
      i = j - 1;
      continue;
    }

    if (entry.kind === "tool" && entry.name === "question") {
      container.append(buildQuestionSummaryNode(entry));
      continue;
    }

    if (entry.kind === "assistant") {
      const box = el("div", "tui-commentary-entry");
      box.setAttribute("data-step", String(entry.step ?? ""));
      renderSafeMarkdown(box, entry.text);
      container.append(box);
      continue;
    }

    if (entry.kind === "note") {
      container.append(el("div", `tui-note ${entry.level || ""}`, entry.text));
      continue;
    }
  }
}

function renderArtifactCard(entry) {
  const card = el("div", "artifact-card");
  const head = el("div", "artifact-head");
  head.append(
    el("span", "artifact-badge", "生成产物"),
    el("span", "artifact-tool", entry.toolName || "tool")
  );
  card.append(head);
  for (const art of entry.artifacts || []) {
    const item = el("div", "artifact-item");
    const titleRow = el("div", "artifact-title-row");
    titleRow.append(
      el("span", "artifact-title", art.title || art.id),
      el("span", "artifact-mime", `${art.kind} · ${art.mimeType || ""}`)
    );
    item.append(titleRow);
    if (art.path) {
      const pathRow = el("div", "artifact-path-row");
      pathRow.append(el("span", "artifact-path", art.path));
      const dlBtn = el("button", "artifact-download-btn");
      const dlIcon = document.createElementNS(SVG_NS, "svg");
      dlIcon.setAttribute("viewBox", "0 0 24 24");
      dlIcon.setAttribute("width", "13");
      dlIcon.setAttribute("height", "13");
      dlIcon.setAttribute("fill", "none");
      dlIcon.setAttribute("stroke", "currentColor");
      dlIcon.setAttribute("stroke-width", "1.9");
      dlIcon.setAttribute("stroke-linecap", "round");
      dlIcon.setAttribute("stroke-linejoin", "round");
      dlIcon.setAttribute("aria-hidden", "true");
      const p1 = document.createElementNS(SVG_NS, "path");
      p1.setAttribute("d", "M12 3v12");
      const p2 = document.createElementNS(SVG_NS, "path");
      p2.setAttribute("d", "m7 10 5 5 5-5");
      const p3 = document.createElementNS(SVG_NS, "path");
      p3.setAttribute("d", "M5 20h14");
      dlIcon.append(p1, p2, p3);
      dlBtn.append(dlIcon, el("span", "", "下载文件"));
      dlBtn.type = "button";
      dlBtn.title = `下载 ${art.path}`;
      dlBtn.addEventListener("click", () => {
        void downloadWorkspaceFile(art.path, art.path.split(/[\\/]/).pop() || art.title).catch((err) => {
          showToast(`下载失败: ${err.message}`, "error");
        });
      });
      pathRow.append(dlBtn);
      item.append(pathRow);
    }
    if (art.kind === "image" && typeof art.content === "string" && art.content) {
      const img = document.createElement("img");
      img.className = "artifact-img";
      img.alt = art.title || "image";
      img.src = art.content.startsWith("data:")
        ? art.content
        : `data:${art.mimeType || "image/png"};base64,${art.content}`;
      item.append(img);
    } else if (art.kind === "svg" && typeof art.content === "string" && art.content) {
      const img = document.createElement("img");
      img.className = "artifact-img";
      img.alt = art.title || "svg";
      const b64 = btoa(unescape(encodeURIComponent(art.content)));
      img.src = `data:image/svg+xml;base64,${b64}`;
      item.append(img);
    } else if (typeof art.content === "string" && art.content) {
      const details = document.createElement("details");
      details.className = "artifact-details";
      const summary = document.createElement("summary");
      summary.textContent = "查看内容";
      const pre = el("pre", "artifact-pre", art.content);
      details.append(summary, pre);
      item.append(details);
    }
    card.append(item);
  }
  return card;
}

export function renderTranscript() {
  hooks.onSyncViewMode();
  const timeline = $("timeline");
  if (!timeline) return;
  const prevScrollTop = timeline.scrollTop;

  programmaticScroll = true;
  timeline.replaceChildren();

  const turns = groupEntriesIntoTurns(state.entries, state.isRunning, state.toolMeta);
  let userTurnIdx = 0;

  for (const turn of turns) {
    if (turn.userEntry) {
      const rawText = String(turn.userEntry.text ?? "");
      if (rawText.startsWith("# Questions\n") || rawText.startsWith("# Questions\r\n")) {
        const qaCard = buildQuestionAnswerCard(rawText);
        if (qaCard) {
          timeline.append(qaCard);
        }
      } else {
        const userNode = el("div", "tui-user-entry", rawText);
        const compactPreview = rawText.replace(/\s+/g, " ").trim().slice(0, 42);
        userNode.setAttribute("data-turn-index", String(userTurnIdx++));
        userNode.setAttribute("data-turn-preview", compactPreview || "用户消息");
        timeline.append(userNode);
      }
    }

    let liveWrap = null;
    if (turn.processEntries.length > 0) {
      const shouldCollapse = !turn.isLive && turn.hasFinalAnswer;
      if (shouldCollapse) {
        const isExpanded = state.expandedTurnProcesses.has(turn.turnKey);
        const collapseWrap = el("div", `turn-process-collapse${isExpanded ? " expanded" : ""}`);
        const toggle = el("button", "turn-process-toggle");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", isExpanded ? "true" : "false");
        const chev = createActionIconSvg("chevron", 12);
        chev.classList.add("inline-chev");
        if (isExpanded) chev.classList.add("open");
        toggle.append(el("span", "turn-process-toggle-label", summarizeTurnProcess(turn)));
        if (turn.stats.errorCount > 0) {
          toggle.append(el("span", "turn-process-toggle-err", `${turn.stats.errorCount} 异常`));
        }
        toggle.append(chev);
        toggle.addEventListener("click", () => {
          if (state.expandedTurnProcesses.has(turn.turnKey)) {
            state.expandedTurnProcesses.delete(turn.turnKey);
          } else {
            state.expandedTurnProcesses.add(turn.turnKey);
          }
          renderTranscript();
        });
        collapseWrap.append(toggle);
        if (isExpanded) {
          const body = el("div", "turn-process-body");
          appendProcessSequence(body, turn.processEntries, false);
          collapseWrap.append(body);
        }
        timeline.append(collapseWrap);
      } else {
        liveWrap = el("div", "turn-process-live");
        appendProcessSequence(liveWrap, turn.processEntries, turn.isLive);
        timeline.append(liveWrap);
      }
    }

    if (turn.isLive) {
      const runningTool = [...turn.processEntries].reverse().find((e) => e.kind === "tool" && e.status === "running");
      if (runningTool) {
        const info = formatToolItemDisplay(runningTool, state.toolMeta);
        const bar = el("div", "turn-live-status-bar");
        bar.setAttribute("data-live-bar-call", runningTool.callId || "");
        const text = runningTool.progress?.message
          ? [runningTool.progress.stage || info.title, runningTool.progress.message].filter(Boolean).join(" · ")
          : `正在执行 ${info.title}${info.subtitle ? ` · ${info.subtitle}` : ""}`;
        const textSpan = el("span", "turn-live-status-text", text);
        textSpan.title = text;
        bar.append(textSpan);
        const hasStart = typeof runningTool.startedAt === "number" && Number.isFinite(runningTool.startedAt);
        const initialElapsed = hasStart ? Math.max(0, Date.now() - runningTool.startedAt) : 0;
        const timer = el("span", "turn-process-elapsed", initialElapsed >= 1000 ? formatDurationZh(initialElapsed) : "");
        if (hasStart) {
          timer.setAttribute("data-live-process-timer", "true");
          timer.setAttribute("data-turn-start", String(runningTool.startedAt));
        }
        bar.append(timer);
        (liveWrap || timeline).append(bar);
      }
    }

    // 最终交付正文与产物卡片永远处于折叠容器之外
    for (const fEntry of turn.finalEntries) {
      const box = el("div", "tui-assistant-entry is-final");
      box.setAttribute("data-step", String(fEntry.step ?? ""));
      renderSafeMarkdown(box, fEntry.text);
      timeline.append(box);
    }

    for (const artEntry of turn.artifacts) {
      timeline.append(renderArtifactCard(artEntry));
    }

    if (turn.turnSummary) {
      const entry = turn.turnSummary;
      const s = entry.summary;
      const wrap = el("div", "tui-turn-summary-wrap");
      const elapsedMs = typeof entry.elapsedMs === "number"
        ? entry.elapsedMs
        : Math.round((Number.parseFloat(String(entry.elapsedSec ?? "0")) || 0) * 1000);
      const durText = elapsedMs > 0 ? formatDurationZh(elapsedMs) : `${entry.elapsedSec}s`;
      const statusLabel = s.status === "completed"
        ? ""
        : s.status === "cancelled"
          ? "已取消 · "
          : s.status === "partial"
            ? "部分完成 · "
            : s.status === "blocked"
              ? "已阻断 · "
              : `${s.status} · `;

      const expanded = entry._summaryExpanded === true;
      const btn = el("button", `tui-turn-summary-btn${s.status !== "completed" ? " warn" : ""}`);
      btn.type = "button";
      btn.append(el("span", "", `${statusLabel}用时 ${durText}`));
      const chev = createActionIconSvg("chevron", 12);
      chev.classList.add("inline-chev");
      if (expanded) chev.classList.add("open");
      btn.append(chev);
      btn.addEventListener("click", () => {
        entry._summaryExpanded = !expanded;
        renderTranscript();
      });
      wrap.append(btn);

      if (expanded) {
        const parts = [
          s.mode === "plan" ? "Plan" : "Build",
          `${s.steps} 步`,
          `${s.toolCallsExecuted} 次工具`
        ];
        if (s.usage?.totalTokens) parts.push(`${s.usage.totalTokens.toLocaleString()} tokens`);
        if (s.endReason) parts.push(s.endReason);
        wrap.append(el("div", "tui-turn-summary-detail", parts.join(" · ")));
      }
      timeline.append(wrap);
    }
  }

  if (!state.userScrolledUp) {
    timeline.scrollTop = timeline.scrollHeight;
  } else {
    const maxScroll = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
    timeline.scrollTop = Math.min(prevScrollTop, maxScroll);
  }
  requestAnimationFrame(() => {
    programmaticScroll = false;
    renderTurnScrubber();
  });
  updateJumpLatestPill();
}

export function scheduleTranscriptRender() {
  if (state.renderRaf) return;
  state.renderRaf = requestAnimationFrame(() => {
    state.renderRaf = 0;
    renderTranscript();
  });
}

/**
 * 流式 delta 增量补丁：仅重渲当前 step 的 assistant 文本节点，保持工具分组/弹层按钮
 * DOM 稳定。返回 false 时调用方回退全量渲染。
 */
export function patchStreamingAssistantText(step, text) {
  if (typeof step !== "number" || !Number.isFinite(step)) return false;
  const timeline = $("timeline");
  if (!timeline) return false;
  const nodes = timeline.querySelectorAll(
    `.tui-assistant-entry[data-step="${step}"], .tui-commentary-entry[data-step="${step}"]`
  );
  const node = nodes.length > 0 ? nodes[nodes.length - 1] : null;
  if (!node) return false;
  renderSafeMarkdown(node, text);
  if (!state.userScrolledUp) {
    scrollTimelineToBottom(timeline);
  }
  updateJumpLatestPill();
  return true;
}

export function patchLiveToolProgress(callId, progress) {
  if (!callId || !progress) return false;
  const timeline = $("timeline");
  if (!timeline) return false;
  const text = [progress.stage, progress.message].filter(Boolean).join(" · ");
  let patched = false;

  const progNode = timeline.querySelector(`[data-tool-progress-call="${callId}"]`);
  if (progNode) {
    progNode.classList.remove("hidden");
    const label = progNode.querySelector(".activity-tool-progress-text");
    if (label) label.textContent = text;
    if (typeof progress.percent === "number") {
      let fill = progNode.querySelector(".activity-progress-fill");
      if (!fill) {
        const bar = el("div", "activity-progress-bar");
        fill = el("div", "activity-progress-fill");
        bar.append(fill);
        progNode.append(bar);
      }
      fill.style.width = `${Math.max(0, Math.min(100, progress.percent))}%`;
    }
    patched = true;
  }

  const barNode = timeline.querySelector(`[data-live-bar-call="${callId}"] .turn-live-status-text`);
  if (barNode) {
    barNode.textContent = text;
    barNode.title = text;
    patched = true;
  }

  return patched;
}

/**
 * 流式思考增量补丁：思考行折叠时仅更新状态字数；展开时在独立滚动容器内原地更新思考文本。
 */
export function patchStreamingReasoningText(step, text) {
  const timeline = $("timeline");
  if (!timeline) return false;
  const groups = timeline.querySelectorAll(".thinking-only-group");
  const lastGroup = groups.length > 0 ? groups[groups.length - 1] : null;
  if (!lastGroup) return false;
  const meta = lastGroup.querySelector(".turn-process-meta");
  const charLen = String(text || "").trim().length;
  if (meta && charLen > 0) {
    meta.textContent = `· ${charLen} 字`;
  }
  if (!lastGroup.classList.contains("expanded")) {
    return true;
  }
  const scrollBody = lastGroup.querySelector(".thinking-scroll-body");
  const rNodes = lastGroup.querySelectorAll(`.turn-process-reasoning[data-reasoning-step="${step}"]`);
  const rNode = rNodes.length > 0 ? rNodes[rNodes.length - 1] : null;
  if (!rNode) return false;
  const wasNearBottom = scrollBody
    ? (scrollBody.scrollHeight - scrollBody.scrollTop - scrollBody.clientHeight <= 24)
    : false;
  rNode.textContent = text;
  if (scrollBody && wasNearBottom) {
    scrollBody.scrollTop = scrollBody.scrollHeight;
  }
  return true;
}

export function updateLiveProcessTimers() {
  const timeline = $("timeline");
  if (!timeline) return;
  const nodes = timeline.querySelectorAll('[data-live-process-timer="true"]');
  const now = Date.now();
  for (const node of nodes) {
    const start = Number(node.getAttribute("data-turn-start") || state.turnStartMs || 0);
    if (start > 0) {
      const elapsed = Math.max(0, now - start);
      node.textContent = elapsed >= 1000 ? formatDurationZh(elapsed) : "";
    }
  }
}

export function updateJumpLatestPill() {
  const timeline = $("timeline");
  const pill = $("jump-latest-btn");
  if (!timeline || !pill) return;
  const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
  const show = state.entries.length > 0 && state.userScrolledUp && dist > 28;
  pill.classList.toggle("hidden", !show);
}

export function toggleAllToolOutputs() {
  const expandable = state.entries.filter((e) => e.kind === "tool" && isToolExpandable(e));
  if (expandable.length === 0) return;
  const shouldExpand = expandable.some((e) => e.collapsed !== false);
  for (const e of expandable) e.collapsed = !shouldExpand;
  renderTranscript();
}

export function toggleAllToolGroups() {
  const thinkingAnchors = [];
  const toolGroupIds = [];
  const turnProcessKeys = [];
  const turns = groupEntriesIntoTurns(state.entries, state.isRunning, state.toolMeta);
  for (const t of turns) {
    if (!t.isLive && t.hasFinalAnswer && t.processEntries.length > 0) {
      turnProcessKeys.push(t.turnKey);
    }
  }
  for (let i = 0; i < state.entries.length; i++) {
    if (!isProcessEntry(state.entries[i])) continue;
    const group = [state.entries[i]];
    let j = i + 1;
    while (j < state.entries.length && isProcessEntry(state.entries[j])) {
      group.push(state.entries[j]);
      j++;
    }
    const firstTool = group.find((g) => g.kind === "tool");
    if (firstTool?.callId) {
      toolGroupIds.push(firstTool.callId);
    } else {
      thinkingAnchors.push(group[0]);
    }
    i = j - 1;
  }
  if (thinkingAnchors.length === 0 && toolGroupIds.length === 0 && turnProcessKeys.length === 0) return;
  const shouldExpand =
    turnProcessKeys.some((k) => !state.expandedTurnProcesses.has(k)) ||
    thinkingAnchors.some((a) => a._thinkingExpanded !== true) ||
    toolGroupIds.some((id) => !state.expandedToolGroups.has(id));
  for (const k of turnProcessKeys) {
    if (shouldExpand) state.expandedTurnProcesses.add(k);
    else state.expandedTurnProcesses.delete(k);
  }
  for (const a of thinkingAnchors) a._thinkingExpanded = shouldExpand;
  for (const id of toolGroupIds) {
    if (shouldExpand) {
      state.collapsedToolGroups.delete(id);
      state.expandedToolGroups.add(id);
    } else {
      state.expandedToolGroups.delete(id);
      state.collapsedToolGroups.add(id);
    }
  }
  renderTranscript();
}

export function loadHistoryIntoEntries(messages) {
  state.entries = [];
  state.collapsedToolGroups.clear();
  state.expandedToolGroups.clear();
  state.expandedTurnProcesses.clear();
  state.expandedPlumbingGroups.clear();
  state.expandedDetailBlocks.clear();
  state.userScrolledUp = false;
  state.sessionTitle = "";

  let restoredTokens = 0;
  let restoredElapsedMs = 0;
  const toolById = new Map();
  for (const m of messages) {
    if (m.time && typeof m.time.start === "number" && typeof m.time.end === "number" && m.time.end >= m.time.start) {
      restoredElapsedMs += m.time.end - m.time.start;
    }
    if (m.role === "user") {
      if (!state.sessionTitle) {
        const line = m.content.replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      state.entries.push({ kind: "user", text: m.content });
    } else if (m.role === "assistant") {
      restoredTokens += m.usage?.totalTokens ?? 0;
      if (m.reasoningContent && m.reasoningContent.trim() !== "") {
        state.entries.push({ kind: "reasoning", step: 0, text: m.reasoningContent });
      }
      if (m.content && m.content.trim() !== "") {
        state.entries.push({
          kind: "assistant",
          text: m.content,
          ...(m.phase ? { phase: m.phase } : {})
        });
      }
      for (const tc of m.toolCalls ?? []) {
        const toolEntry = {
          kind: "tool",
          callId: tc.id,
          name: tc.name,
          rawArguments: tc.rawArguments,
          argsPreview: formatArgsPreview(tc.rawArguments),
          status: "ok",
          resultPreview: "done",
          collapsed: true
        };
        toolById.set(tc.id, toolEntry);
        state.entries.push(toolEntry);
      }
    } else if (m.role === "tool" && m.toolCallId) {
      const target = toolById.get(m.toolCallId);
      if (target) {
        const compact = m.content.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
        target.fullOutput = m.content;
        target.outcome = m.toolOutcome;
        target.subagentUsage = m.subagentUsage;
        target.subagentReceipt = parseJsonObject(m.content)?.subagentReceipt;
        if (m.toolStatus === "completed" || m.toolStatus === "error" || m.toolStatus === "cancelled") {
          target.status = m.toolStatus === "completed" ? "ok" : "error";
        } else if (m.content.startsWith("错误") || m.content.startsWith("策略拒绝") || m.content.startsWith("[恢复提示]")) {
          target.status = "error";
        }
        if (m.time && typeof m.time.start === "number" && typeof m.time.end === "number") {
          target.timeStart = m.time.start;
          target.timeEnd = m.time.end;
          target.elapsedMs = Math.max(0, m.time.end - m.time.start);
        }
      }
    }
  }
  state.sessionElapsedMs = restoredElapsedMs;
  state.turnStartMs = 0;
  state.turnStepTokens = 0;
  state.sessionTotalTokens = restoredTokens;
  state.lastTokens = restoredTokens;
  state.contextTokens = 0;
  renderTranscript();
  hooks.onRenderSidebar();
}
