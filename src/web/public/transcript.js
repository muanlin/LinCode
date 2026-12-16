/**
 * LinCode Web UI 对话流与工具分组 1:1 渲染模块（零 innerHTML 安全渲染）
 */

import {
  formatArgsPreview,
  isToolExpandable,
  isToolGroupCollapsed as checkToolGroupCollapsed,
  parseJsonObject,
  resolveToolDisplay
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

function isToolGroupCollapsed(group) {
  return checkToolGroupCollapsed(group, state.collapsedToolGroups, state.expandedToolGroups);
}

function buildToolBoxNode(entry) {
  if (entry.name === "question" && entry.status !== "error") {
    const args = parseJsonObject(entry.rawArguments);
    const qCount = Array.isArray(args?.questions) ? Math.max(1, args.questions.length) : 1;
    const wrap = el("div", "tui-question-summary");
    const ns = "http://www.w3.org/2000/svg";
    const icon = document.createElementNS(ns, "svg");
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
    const circle = document.createElementNS(ns, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "10");
    const p1 = document.createElementNS(ns, "path");
    p1.setAttribute("d", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3");
    const p2 = document.createElementNS(ns, "path");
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
      const chev = el("span", "q-summary-chev", entry.collapsed ? "›" : "⌄");
      head.append(chev);
      head.addEventListener("click", () => {
        entry.collapsed = !entry.collapsed;
        renderTranscript();
      });
    }
    wrap.append(head);
    if (expandable && !entry.collapsed && entry.fullOutput) {
      const detail = el("div", "q-detail", entry.fullOutput);
      wrap.append(detail);
    }
    return wrap;
  }

  const resolved = resolveToolDisplay(entry);
  const box = el("div", "tui-tool-box");
  const top = el("div", "tui-tool-top");
  top.append(el("span", "box-branch", "╭─"), el("span", "tool-gear", "⚙"), el("span", "tool-fn", entry.name));
  if (resolved.headerArgs) {
    top.append(el("span", "tool-args", `(${resolved.headerArgs})`));
  }
  box.append(top);

  if (entry.status === "running") {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "╰─"), el("span", "", "⟳"), el("span", "dim-text", "running..."));
    box.append(mid);
    return box;
  }

  const expandable = isToolExpandable(entry);
  const elapsed = entry.elapsedMs !== undefined ? ` (${entry.elapsedMs}ms)` : "";
  const statusIcon = el("span", entry.status === "ok" ? "stat-add" : "stat-del", entry.status === "ok" ? "✓" : "✗");

  if (expandable && !entry.collapsed && resolved.expandableText) {
    const mid = el("div", "tui-tool-mid");
    mid.append(el("span", "box-branch", "├─"), statusIcon);
    if (resolved.collapsedSuffix) mid.append(el("span", "dim-text", resolved.collapsedSuffix));
    if (elapsed) mid.append(el("span", "dim-text", elapsed));
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 收起]");
    toggle.addEventListener("click", () => {
      entry.collapsed = true;
      renderTranscript();
    });
    mid.append(toggle);
    box.append(mid);

    const body = el("div", "tui-tool-expanded");
    const lines = resolved.expandableText.replace(/\r\n/g, "\n").split("\n").slice(0, 80);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i];
      const row = el("div", "tui-tool-line");
      if (entry.status !== "ok") row.classList.add("err");
      else if (resolved.colorizeDiff) {
        if (lineText.startsWith("+") && !lineText.startsWith("+++")) row.classList.add("add");
        else if (lineText.startsWith("-") && !lineText.startsWith("---")) row.classList.add("del");
        else if (lineText.startsWith("@@")) row.classList.add("hunk");
      }
      if (resolved.showLineNumbers) {
        row.append(el("span", "ln", String(i + 1)));
      }
      row.append(el("span", "", lineText || " "));
      body.append(row);
    }
    box.append(body);

    const bot = el("div", "tui-tool-mid");
    bot.append(el("span", "box-branch", "╰─"), el("span", "dim-text", "end"));
    box.append(bot);
    return box;
  }

  const bot = el("div", "tui-tool-mid");
  bot.append(
    el("span", "box-branch", "╰─"),
    statusIcon,
    el("span", entry.status === "ok" ? "dim-text" : "error-text", entry.resultPreview || "done")
  );
  if (resolved.collapsedSuffix) bot.append(el("span", "dim-text", resolved.collapsedSuffix));
  if (elapsed) bot.append(el("span", "dim-text", elapsed));
  if (expandable) {
    const toggle = el("button", "tui-tool-toggle", "[Ctrl+O 展开]");
    toggle.addEventListener("click", () => {
      entry.collapsed = false;
      renderTranscript();
    });
    bot.append(toggle);
  }
  box.append(bot);
  return box;
}

function buildToolGroupNode(group) {
  const groupId = group[0].callId;
  const collapsed = isToolGroupCollapsed(group);
  const runningTool = [...group].reverse().find((t) => t.status === "running");
  const errorCount = group.filter((t) => t.status === "error").length;
  const uniqueNames = [];
  for (const t of group) {
    if (!uniqueNames.includes(t.name)) uniqueNames.push(t.name);
  }
  const namesText = uniqueNames.length > 3
    ? `${uniqueNames.slice(0, 3).join(", ")} 等`
    : uniqueNames.join(", ");
  const totalMs = group.reduce((acc, t) => acc + (t.elapsedMs ?? 0), 0);

  const wrap = el("div", "tui-tool-group");
  const head = el("button", "tui-tool-group-head");
  head.type = "button";
  head.append(el("span", "tool-gear", collapsed ? "▸" : "▾"));
  head.append(
    el(
      "span",
      runningTool ? "warn-text" : errorCount > 0 ? "warn-text" : "stat-add",
      runningTool ? "⟳" : errorCount > 0 ? "⚠" : "✓"
    )
  );
  const titleText = collapsed
    ? runningTool
      ? `正在执行第 ${group.length} 个工具 (${runningTool.name})`
      : `已执行 ${group.length} 个工具`
    : `执行流程 · ${group.length} 个工具`;
  head.append(el("span", "", `${titleText} (${namesText})`));
  if (!runningTool && errorCount > 0) head.append(el("span", "error-text", `· ${errorCount} 项异常`));
  if (!runningTool && totalMs > 0) head.append(el("span", "dim-text", `(${totalMs}ms)`));
  head.append(el("span", "dim-text", collapsed ? "[点击/Ctrl+E 展开]" : "[点击/Ctrl+E 收起]"));

  head.addEventListener("click", () => {
    if (collapsed) {
      state.collapsedToolGroups.delete(groupId);
      state.expandedToolGroups.add(groupId);
    } else {
      state.expandedToolGroups.delete(groupId);
      state.collapsedToolGroups.add(groupId);
    }
    renderTranscript();
  });
  wrap.append(head);

  if (!collapsed) {
    const body = el("div", "tui-tool-group-body");
    for (const item of group) {
      body.append(buildToolBoxNode(item));
    }
    wrap.append(body);
  }
  return wrap;
}

function buildQuestionAnswerCard(rawText) {
  const body = rawText.replace(/^#\s*Questions\r?\n+/i, "").trim();
  if (!body) return null;
  const blocks = body.split(/\r?\n\r?\n+/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length === 0) return null;

  const card = el("div", "qa-answer-card");
  const head = el("div", "qa-answer-head");
  head.append(el("span", "qa-answer-badge", "✓ 已回答"));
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

function isProcessEntry(entry) {
  if (!entry) return false;
  if (entry.kind === "reasoning" || entry.kind === "thinking") return true;
  if (entry.kind === "tool" && entry.name !== "question") return true;
  return false;
}

function formatDurationZh(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

function buildUnifiedProcessGroup(group, isTailOfTimeline) {
  const anchor = group[0];
  const expanded = anchor._processExpanded === true;
  const running =
    group.some((e) => e.kind === "thinking" || (e.kind === "tool" && e.status === "running")) ||
    (state.isRunning && isTailOfTimeline);
  const hasError = group.some((e) => e.kind === "tool" && e.status === "error");
  const totalToolMs = group.reduce((acc, e) => acc + (e.kind === "tool" && typeof e.elapsedMs === "number" ? e.elapsedMs : 0), 0);

  let statusLabel = "已完成";
  if (running) {
    statusLabel = "执行中…";
  } else if (totalToolMs > 0) {
    statusLabel = `${hasError ? "已结束" : "已完成"}，用时 ${formatDurationZh(totalToolMs)}`;
  } else if (hasError) {
    statusLabel = "执行结束";
  }

  const wrap = el("div", `turn-process-group${expanded ? " expanded" : ""}${running ? " running" : ""}`);
  const toggle = el("button", "turn-process-toggle");
  toggle.type = "button";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");

  const ns = "http://www.w3.org/2000/svg";
  const chev = document.createElementNS(ns, "svg");
  chev.setAttribute("class", "turn-process-chev");
  chev.setAttribute("viewBox", "0 0 24 24");
  chev.setAttribute("width", "14");
  chev.setAttribute("height", "14");
  chev.setAttribute("fill", "none");
  chev.setAttribute("stroke", "currentColor");
  chev.setAttribute("stroke-width", "1.9");
  chev.setAttribute("stroke-linecap", "round");
  chev.setAttribute("stroke-linejoin", "round");
  chev.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "m6 9 6 6 6-6");
  chev.append(p);

  toggle.append(el("span", "turn-process-label", statusLabel), chev);
  toggle.addEventListener("click", () => {
    anchor._processExpanded = !expanded;
    renderTranscript();
  });
  wrap.append(toggle);

  if (expanded) {
    const body = el("div", "turn-process-body");
    for (const item of group) {
      if (item.kind === "reasoning") {
        if (item.text && item.text.trim()) {
          body.append(el("div", "turn-process-reasoning", item.text));
        }
      } else if (item.kind === "thinking") {
        body.append(el("div", "turn-process-thinking", item.text || "思考中…"));
      } else if (item.kind === "tool") {
        body.append(buildToolBoxNode(item));
      }
    }
    wrap.append(body);
  }
  return wrap;
}

export function renderTranscript() {
  hooks.onSyncViewMode();
  const timeline = $("timeline");
  if (!timeline) return;
  timeline.replaceChildren();

  for (let i = 0; i < state.entries.length; i++) {
    const entry = state.entries[i];
    if (entry.kind === "user") {
      const rawText = String(entry.text ?? "");
      if (rawText.startsWith("# Questions\n") || rawText.startsWith("# Questions\r\n")) {
        const qaCard = buildQuestionAnswerCard(rawText);
        if (qaCard) {
          timeline.append(qaCard);
          continue;
        }
      }
      timeline.append(el("div", "tui-user-entry", rawText));
      continue;
    }
    if (entry.kind === "assistant") {
      const box = el("div", "tui-assistant-entry");
      box.setAttribute("data-step", String(entry.step ?? ""));
      renderSafeMarkdown(box, entry.text);
      timeline.append(box);
      continue;
    }
    if (isProcessEntry(entry)) {
      const group = [entry];
      let j = i + 1;
      while (j < state.entries.length && isProcessEntry(state.entries[j])) {
        group.push(state.entries[j]);
        j++;
      }
      const isTail = j >= state.entries.length;
      timeline.append(buildUnifiedProcessGroup(group, isTail));
      i = j - 1;
      continue;
    }
    if (entry.kind === "note") {
      timeline.append(el("div", `tui-note ${entry.level || ""}`, entry.text));
      continue;
    }
    if (entry.kind === "turn_summary") {
      const s = entry.summary;
      const row = el("div", "tui-turn-summary");
      const modeCls = s.status === "completed" ? (s.mode === "plan" ? "plan" : "build") : "warn";
      const modeLabel = s.status === "completed"
        ? (s.mode === "plan" ? "Plan" : "Build")
        : s.status === "cancelled"
          ? "⚠ cancelled"
          : `⚠ ${s.status}`;
      row.append(el("span", `summary-status ${modeCls}`, modeLabel));
      const parts = [
        `${s.steps} step${s.steps === 1 ? "" : "s"}`,
        `${s.toolCallsExecuted} tool${s.toolCallsExecuted === 1 ? "" : "s"}`
      ];
      if (s.usage) parts.push(`${s.usage.totalTokens} tokens`);
      parts.push(`${entry.elapsedSec}s`);
      if (s.endReason) parts.push(s.endReason);
      row.append(document.createTextNode(`· ${parts.join(" · ")}`));
      timeline.append(row);
      continue;
    }
    if (entry.kind === "artifact") {
      const card = el("div", "artifact-card");
      const head = el("div", "artifact-head");
      head.append(
        el("span", "artifact-badge", "ARTIFACT"),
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
          const dlBtn = el("button", "artifact-download-btn", "⬇ 下载");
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
          // 通过 data:image/svg+xml 渲染在 <img> 内，彻底隔离 SVG 脚本防 XSS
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
      timeline.append(card);
      continue;
    }
    if (entry.kind === "tool") {
      timeline.append(buildToolBoxNode(entry));
    }
  }

  if (!state.userScrolledUp) {
    timeline.scrollTop = timeline.scrollHeight;
  }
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
 * DOM 稳定。全量 replaceChildren 会在 mousedown/mouseup 之间销毁点击目标，导致
 * 流式输出期间鼠标无法展开工具链。返回 false 时调用方回退全量渲染。
 */
export function patchStreamingAssistantText(step, text) {
  if (typeof step !== "number" || !Number.isFinite(step)) return false;
  const timeline = $("timeline");
  if (!timeline) return false;
  const node = timeline.querySelector(`.tui-assistant-entry[data-step="${step}"]`);
  if (!node) return false;
  renderSafeMarkdown(node, text);
  if (!state.userScrolledUp) {
    timeline.scrollTop = timeline.scrollHeight;
  }
  updateJumpLatestPill();
  return true;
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
  const groups = [];
  for (let i = 0; i < state.entries.length; i++) {
    if (state.entries[i].kind !== "tool") continue;
    const g = [state.entries[i]];
    let j = i + 1;
    while (j < state.entries.length && state.entries[j].kind === "tool") {
      g.push(state.entries[j]);
      j++;
    }
    if (g.length >= 2) groups.push(g);
    i = j - 1;
  }
  if (groups.length === 0) return;
  const shouldExpand = groups.some((g) => isToolGroupCollapsed(g));
  for (const g of groups) {
    const id = g[0].callId;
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
  state.userScrolledUp = false;
  state.sessionTitle = "";

  let restoredTokens = 0;
  const toolById = new Map();
  for (const m of messages) {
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
        state.entries.push({ kind: "assistant", text: m.content });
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
        // 优先使用已保存的状态与耗时，旧记录按结果前缀推断状态。
        if (m.toolStatus === "completed" || m.toolStatus === "error" || m.toolStatus === "cancelled") {
          target.status = m.toolStatus === "completed" ? "ok" : "error";
        } else if (m.content.startsWith("错误") || m.content.startsWith("策略拒绝") || m.content.startsWith("[恢复提示]")) {
          target.status = "error";
        }
        if (m.time && typeof m.time.start === "number" && typeof m.time.end === "number") {
          target.elapsedMs = Math.max(0, m.time.end - m.time.start);
        }
      }
    }
  }
  state.lastTokens = restoredTokens;
  renderTranscript();
  hooks.onRenderSidebar();
}
