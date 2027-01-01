/**
 * LinCode Web UI - 右侧审查栏与 Overview 面板 (sidebar-review.js)
 */

import { deriveHistoricalSubagents, formatAgentUsage, overviewTotals } from "./formatters.js";
import { $, el, renderDiffLinesInto } from "./markdown.js";
import { openAgentsModal, openDiffModal, refreshSubagentsQuiet } from "./modals.js";
import { post, state } from "./state.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function createPlanStatusIcon(status) {
  const normalized =
    status === "done" || status === "completed"
      ? "done"
      : status === "in_progress" || status === "running"
        ? "in_progress"
        : status === "failed" || status === "error"
          ? "failed"
          : status === "skipped" || status === "cancelled"
            ? "skipped"
            : "pending";
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", `plan-status-icon status-${normalized}`);
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");

  const add = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    svg.append(node);
  };

  if (normalized === "done") {
    add("circle", { cx: 8, cy: 8, r: 6.25, fill: "none", stroke: "currentColor", "stroke-width": 1.35 });
    add("path", { d: "M5.2 8.2 7.1 10.1 10.8 6.1", fill: "none", stroke: "currentColor", "stroke-width": 1.4, "stroke-linecap": "round", "stroke-linejoin": "round" });
  } else if (normalized === "in_progress") {
    add("circle", { class: "plan-dot plan-dot-1", cx: 5.35, cy: 5.35, r: 1.65, fill: "currentColor" });
    add("circle", { class: "plan-dot plan-dot-2", cx: 10.65, cy: 5.35, r: 1.65, fill: "currentColor" });
    add("circle", { class: "plan-dot plan-dot-3", cx: 10.65, cy: 10.65, r: 1.65, fill: "currentColor" });
    add("circle", { class: "plan-dot plan-dot-4", cx: 5.35, cy: 10.65, r: 1.65, fill: "currentColor" });
  } else if (normalized === "failed") {
    add("circle", { cx: 8, cy: 8, r: 6.25, fill: "none", stroke: "currentColor", "stroke-width": 1.35 });
    add("path", { d: "M5.8 5.8 10.2 10.2", fill: "none", stroke: "currentColor", "stroke-width": 1.35, "stroke-linecap": "round" });
    add("path", { d: "M10.2 5.8 5.8 10.2", fill: "none", stroke: "currentColor", "stroke-width": 1.35, "stroke-linecap": "round" });
  } else if (normalized === "skipped") {
    add("circle", { cx: 8, cy: 8, r: 6.25, fill: "none", stroke: "currentColor", "stroke-width": 1.35 });
    add("path", { d: "M5.3 8h5.4", fill: "none", stroke: "currentColor", "stroke-width": 1.35, "stroke-linecap": "round" });
  } else {
    add("circle", { cx: 8, cy: 8, r: 6.25, fill: "none", stroke: "currentColor", "stroke-width": 1.35 });
  }
  return svg;
}

const hooks = {
  onRenderContextRing: () => {}
};

export function configureSidebarReview(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

export function setRightSidebarCollapsed(collapsed) {
  document.body.classList.toggle("collapse-right", Boolean(collapsed));
  const btn = $("toggle-sidebar-btn");
  if (btn) {
    btn.classList.toggle("active", !collapsed);
    btn.setAttribute("aria-pressed", collapsed ? "false" : "true");
  }
}

export function initRightSidebar() {
  setRightSidebarCollapsed(window.innerWidth < 1200);
  switchReviewTab("overview");
}

export function renderSidebar() {
  const titleNode = $("sb-session-title");
  if (titleNode) {
    titleNode.textContent = state.sessionTitle || (state.sessionId ? `Session: ${state.sessionId}` : "New Session");
  }
  const metaNode = $("sb-session-meta");
  if (metaNode) {
    const pct = state.lastTokens > 0 && state.maxContextTokens > 0
      ? ` (${Math.min(100, Math.round((state.lastTokens / state.maxContextTokens) * 100))}%)`
      : "";
    metaNode.textContent = `${state.lastTokens} tokens${pct} · ${state.toolNames.length} tools`;
  }

  // 任务规划
  const steps = state.taskPlan?.steps ?? [];
  const done = steps.filter((s) => s.status === "done").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const ratio = $("sb-plan-ratio");
  if (ratio) {
    ratio.textContent = steps.length > 0 ? `${done}/${steps.length} · ${Math.round((done / steps.length) * 100)}%` : "0";
  }
  const headerPlanBadge = $("header-plan-badge");
  if (headerPlanBadge) {
    if (steps.length > 0) {
      headerPlanBadge.textContent = `${done}/${steps.length}`;
      headerPlanBadge.classList.remove("hidden");
    } else {
      headerPlanBadge.classList.add("hidden");
    }
  }
  const progWrap = $("sb-plan-progress-wrap");
  const progFill = $("sb-plan-progress-fill");
  const failedBadge = $("sb-plan-failed");
  if (progWrap && progFill) {
    progWrap.classList.toggle("hidden", steps.length === 0);
    progFill.style.width = steps.length > 0 ? `${Math.round((done / steps.length) * 100)}%` : "0%";
  }
  if (failedBadge) {
    failedBadge.classList.toggle("hidden", failed === 0);
    failedBadge.textContent = failed > 0 ? `${failed} failed` : "";
  }
  const goalEl = $("sb-plan-goal");
  if (goalEl) {
    goalEl.classList.toggle("hidden", !state.taskPlan?.goal);
    goalEl.textContent = state.taskPlan?.goal || "";
  }
  const stepsEl = $("sb-plan-steps");
  if (stepsEl) {
    stepsEl.replaceChildren();
    if (steps.length === 0) {
      stepsEl.append(el("div", "sb-empty-hint", "暂无任务拆解"));
    } else {
      for (const st of steps) {
        const row = el("div", `sb-step plan-step ${st.status}`);
        row.append(createPlanStatusIcon(st.status), el("span", "", st.title));
        stepsEl.append(row);
        if ((st.status === "in_progress" || st.status === "failed") && st.preview) {
          stepsEl.append(el("div", "sb-step-preview", st.preview));
        }
      }
    }
  }

  // 子代理实时观测（仅当存在记录或共享预算活跃时显示，保持单会话零噪音）
  const subBlock = $("sb-subagents-block");
  const subRatio = $("sb-subagents-ratio");
  const subBudgetEl = $("sb-subagents-budget");
  const subListEl = $("sb-subagents-list");
  if (subBlock && subRatio && subBudgetEl && subListEl) {
    const runs = deriveHistoricalSubagents(state.entries, state.subagents, state.sessionId);
    subBlock.classList.toggle("hidden", runs.length === 0);
    if (runs.length > 0) {
      const activeCount = runs.filter((r) => r.status === "running" || r.status === "queued").length;
      subRatio.textContent = activeCount > 0 ? `${activeCount} active / ${runs.length}` : String(runs.length);
      const b = state.subagentBudget;
      if (b) {
        subBudgetEl.classList.remove("hidden");
        subBudgetEl.textContent = `共享预算: steps ${b.usedSteps}/${b.maxTotalSteps} · tools ${b.usedToolCalls}/${b.maxTotalToolCalls}`;
      } else {
        subBudgetEl.classList.add("hidden");
      }
      subListEl.replaceChildren();
      for (const r of runs.slice(-4).reverse()) {
        const cls = r.status === "running" || r.status === "queued" ? "in_progress" : r.status === "completed" ? "done" : "failed";
        const row = el("div", `sb-step ${cls}`);
        row.append(
          el("span", `status-dot ${r.needsRevision ? "in_progress" : r.status}`),
          el("span", "", `${r.role || r.runId.slice(0, 8)} [${r.needsRevision ? "待修改" : r.status}]`)
        );
        if (r.status === "running" || r.status === "queued") {
          const stopBtn = el("button", "link-btn danger-text", "中止");
          stopBtn.type = "button";
          stopBtn.style.marginLeft = "auto";
          stopBtn.addEventListener("click", async () => {
            await post(`/api/subagents/${encodeURIComponent(r.runId)}/cancel`);
            await refreshSubagentsQuiet();
          });
          row.append(stopBtn);
        }
        subListEl.append(row);
        if (r.lastProgress) {
          subListEl.append(el("div", "sb-step-preview", r.lastProgress));
        }
      }
    }
  }

  // 文件变更（倒序展示，点击选中内联 Diff）
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  const countNode = $("sb-files-count");
  if (countNode) countNode.textContent = String(ordered.length);
  const diffBtn = $("open-diff-modal-btn");
  if (diffBtn) {
    diffBtn.textContent = `变更 ${ordered.length}`;
    diffBtn.classList.toggle("hidden", ordered.length === 0);
  }
  renderOverviewWidget(steps, done, ordered);

  const listEl = $("sb-files-list");
  const diffBox = $("sb-diff-preview");
  if (!listEl || !diffBox) return;
  listEl.replaceChildren();

  if (ordered.length === 0) {
    listEl.append(el("div", "sb-empty-hint", "暂无文件修改"));
    diffBox.classList.add("hidden");
    return;
  }

  state.selectedFileIndex = Math.max(0, Math.min(ordered.length - 1, state.selectedFileIndex));
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i];
    const row = el("div", `sb-file-row${i === state.selectedFileIndex ? " selected" : ""}`);
    const nameWrap = el("span", "sb-file-name", ch.path);
    nameWrap.title = ch.path;
    const statWrap = el("span", "sb-file-stat");
    if ((ch.addedLines || 0) === 0 && (ch.removedLines || 0) === 0) {
      const tag = ch.kind === "delete" ? "已删除" : ch.kind === "create" ? "产物/新建" : "已更新";
      statWrap.append(el("span", "sb-file-tag", tag));
    } else {
      statWrap.append(el("span", "stat-add", `+${ch.addedLines}`), el("span", "stat-del", `-${ch.removedLines}`));
    }
    row.append(nameWrap, statWrap);
    row.addEventListener("click", () => {
      state.selectedFileIndex = i;
      renderSidebar();
    });
    row.addEventListener("dblclick", () => openDiffModal(i));
    listEl.append(row);
  }

  const selected = ordered[state.selectedFileIndex];
  if (selected) {
    diffBox.classList.remove("hidden");
    $("sb-diff-title").textContent = `Diff · ${selected.path}`;
    renderDiffLinesInto($("sb-diff-lines"), (selected.diffLines ?? []).slice(0, 60));
  }
}

export function switchReviewTab(tabName) {
  const sidebar = $("right-sidebar");
  if (sidebar) sidebar.setAttribute("data-active-tab", tabName);
  document.querySelectorAll(".review-tab").forEach((btn) => {
    const active = btn.getAttribute("data-review-tab") === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".review-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `review-panel-${tabName}`);
  });
}

function formatOverviewDuration(ms) {
  const sec = Math.max(0, Math.floor((ms || 0) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `00:${String(s).padStart(2, "0")}`;
}

export function formatOverviewTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

export function renderOverviewTelemetry() {
  const elapsedEl = $("ov-elapsed-time");
  const tokensEl = $("ov-tokens-count");
  const toolsEl = $("ov-tools-count");
  const statusPill = $("ov-status-pill");
  const liveTurnMs = state.isRunning && state.turnStartMs ? Math.max(0, Date.now() - state.turnStartMs) : 0;
  const totalMs = (state.sessionElapsedMs || 0) + liveTurnMs;
  if (elapsedEl) {
    elapsedEl.textContent = formatOverviewDuration(totalMs);
    elapsedEl.title = `累计用时 ${formatOverviewDuration(totalMs)}${liveTurnMs > 0 ? `（本轮 ${formatOverviewDuration(liveTurnMs)}）` : ""}`;
  }
  const { mainTokens, mainTools, agentTokens, agentTools, partial } = overviewTotals(state);
  if (tokensEl) {
    const displayTokens = mainTokens + agentTokens;
    const ctxPct = state.contextTokens > 0 && state.maxContextTokens > 0
      ? ` · 当前上下文约 ${formatOverviewTokens(state.contextTokens)} (${Math.min(100, Math.round((state.contextTokens / state.maxContextTokens) * 100))}%)`
      : "";
    tokensEl.textContent = (partial ? "≥" : "") + formatOverviewTokens(displayTokens);
    tokensEl.title = `本会话 ${displayTokens.toLocaleString()} Token · 主模型 ${mainTokens.toLocaleString()} · 子代理 ${agentTokens.toLocaleString()}${partial ? "（部分用量待返回或未报告）" : ""}${ctxPct}`;
  }
  if (toolsEl) {
    toolsEl.textContent = String(mainTools + agentTools);
    toolsEl.title = `主模型 ${mainTools} 次 · 子代理 ${agentTools} 次`;
  }
  if (statusPill) {
    const lastStatus = state.entries.findLast(entry => entry.kind === "turn_summary")?.summary?.status;
    const labels = { completed: "已完成", partial: "部分完成", blocked: "已阻断", cancelled: "已取消", error: "执行异常", budget_exhausted: "预算耗尽" };
    statusPill.textContent = state.isRunning ? "执行中" : (labels[lastStatus] ?? (totalMs > 0 ? "已结束" : "空闲"));
    statusPill.classList.toggle("running", Boolean(state.isRunning));
  }
  hooks.onRenderContextRing();
}

export function initSidebarResizers() {
  const root = document.documentElement;
  const savedLeft = Number(localStorage.getItem("lincode.leftSidebarWidth") || "0");
  const savedRight = Number(localStorage.getItem("lincode.rightSidebarWidth") || "0");
  if (savedLeft >= 180 && savedLeft <= 460) root.style.setProperty("--sidebar-width", `${savedLeft}px`);
  if (savedRight >= 240 && savedRight <= 640) root.style.setProperty("--review-width", `${savedRight}px`);

  const bindHandle = (handleId, cssVar, storageKey, prefKey, minW, maxW, isRight) => {
    const handle = $(handleId);
    if (!handle) return;
    handle.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      handle.classList.add("dragging");
      document.body.classList.add("resizing-sidebar");
      const onMove = (e) => {
        const raw = isRight ? window.innerWidth - e.clientX : e.clientX;
        const otherW = isRight
          ? (document.body.classList.contains("collapse-left") ? 0 : (parseInt(getComputedStyle(root).getPropertyValue("--sidebar-width"), 10) || 248))
          : (document.body.classList.contains("collapse-right") ? 0 : (parseInt(getComputedStyle(root).getPropertyValue("--review-width"), 10) || 300));
        const effectiveMax = Math.max(minW, Math.min(maxW, window.innerWidth - otherW - 360));
        const clamped = Math.max(minW, Math.min(effectiveMax, Math.round(raw)));
        root.style.setProperty(cssVar, `${clamped}px`);
      };
      const onUp = () => {
        handle.classList.remove("dragging");
        document.body.classList.remove("resizing-sidebar");
        const val = parseInt(getComputedStyle(root).getPropertyValue(cssVar), 10);
        if (val >= minW && val <= maxW) {
          try { localStorage.setItem(storageKey, String(val)); } catch { /* ignore */ }
          void post("/api/ui-prefs", { [prefKey]: val }).catch(() => {});
        }
        document.removeEventListener("pointermove", onMove);
        document.removeEventListener("pointerup", onUp);
      };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
    });
  };
  bindHandle("left-resize-handle", "--sidebar-width", "lincode.leftSidebarWidth", "leftSidebarWidth", 180, 460, false);
  bindHandle("right-resize-handle", "--review-width", "lincode.rightSidebarWidth", "rightSidebarWidth", 240, 640, true);
}

export function updateAgentClocks() {
  for (const clock of document.querySelectorAll("#ov-agent-runs [data-start]")) {
    clock.textContent = formatOverviewDuration(Date.now() - Number(clock.dataset.start));
  }
}

function renderAgentRuns() {
  const list = $("ov-agent-runs");
  if (!list) return;
  const runs = deriveHistoricalSubagents(state.entries, state.subagents, state.sessionId);
  const scroll = list.scrollTop;
  list.hidden = !runs.length;
  list.replaceChildren();
  for (const r of [...runs].reverse()) {
    const row = el("div", "ov-agent-run " + r.status);
    const status = { running: "运行中", queued: "排队中", completed: "已完成", failed: "失败", cancelled: "已取消" };
    const title = el("div", "truncate", (r.role || "Agent") + " · " + (r.needsRevision ? "待修改" : status[r.status] ?? r.status));
    const tokens = r.usage?.totalTokens ?? r.progressTokens;
    const value = tokens == null ? "—" : (r.tokensPartial ? "≥" : "") + formatOverviewTokens(tokens);
    const stats = el("div", "ov-agent-stats", "Token " + value + " · 工具 " + r.toolCallsExecuted + " · " + r.steps + " 步 · ");
    const start = Date.parse(r.startedAt);
    const clock = el("span", "", formatOverviewDuration((r.finishedAt ? Date.parse(r.finishedAt) : Date.now()) - start));
    if (!r.finishedAt && Number.isFinite(start)) clock.dataset.start = String(start);
    stats.append(clock);
    row.append(title, stats);
    if (r.usage) row.append(el("div", "ov-agent-stats", formatAgentUsage(r)));
    list.append(row);
  }
  list.scrollTop = scroll;
}

function renderOverviewWidget(steps, done, orderedFiles) {
  const diffStatsEl = $("ov-diff-stats");
  if (diffStatsEl) {
    const adds = orderedFiles.reduce((acc, f) => acc + (f.addedLines ?? f.added ?? 0), 0);
    const dels = orderedFiles.reduce((acc, f) => acc + (f.removedLines ?? f.removed ?? 0), 0);
    diffStatsEl.replaceChildren();
    if (orderedFiles.length === 0) {
      diffStatsEl.append(el("span", "ov-count", "0"));
    } else if (adds === 0 && dels === 0) {
      diffStatsEl.append(el("span", "ov-count", `${orderedFiles.length} 项`));
    } else {
      diffStatsEl.append(
        el("span", "ov-count", `${orderedFiles.length} · `),
        el("span", "stat-add", `+${adds}`),
        document.createTextNode(" "),
        el("span", "stat-del", `-${dels}`)
      );
    }
  }

  const ratioEl = $("ov-plan-ratio");
  if (ratioEl) ratioEl.textContent = steps.length > 0 ? `${done}/${steps.length}` : (state.isRunning ? "进行中" : "无");
  const barWrap = $("ov-plan-bar-wrap");
  const barFill = $("ov-plan-bar-fill");
  if (barWrap && barFill) {
    barWrap.classList.toggle("hidden", steps.length === 0);
    if (steps.length > 0) {
      barFill.style.width = `${Math.round((done / steps.length) * 100)}%`;
    }
  }
  const stepsEl = $("ov-plan-steps");
  if (stepsEl) {
    stepsEl.replaceChildren();
    if (steps.length === 0) {
      stepsEl.append(el("div", "ov-step-more", state.isRunning ? "正在执行任务…" : "等待模型提交规划"));
    }
    for (const s of steps.slice(0, 6)) {
      const cls = s.status === "done" ? "done" : s.status === "in_progress" ? "active" : s.status === "failed" ? "failed" : s.status === "skipped" ? "skipped" : "";
      const row = el("div", `ov-step ${cls}`);
      const txt = el("span", "ov-step-text truncate", s.title || s.content || "");
      txt.title = s.title || s.content || "";
      row.append(createPlanStatusIcon(s.status), txt);
      stepsEl.append(row);
    }
    if (steps.length > 6) {
      stepsEl.append(el("div", "ov-step-more", `还有 ${steps.length - 6} 项…`));
    }
  }

  renderAgentRuns();
  const agentsEl = $("ov-agents-count");
  const runs = deriveHistoricalSubagents(state.entries, state.subagents, state.sessionId);
  if (agentsEl) agentsEl.textContent = String(runs.length);
  renderOverviewTelemetry();
}
