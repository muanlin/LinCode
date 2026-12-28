/**
 * LinCode P18/P22 Web 工作台前端逻辑（TUI-Twin 1:1 视觉孪生，原生 ESM 零依赖）。
 *
 * 安全约束：所有模型输出、工具参数、文件路径与 Diff 一律通过
 * textContent / createElement 渲染，严禁对不可信内容拼接 innerHTML，
 * 防止 Prompt Injection / 恶意文件内容触发 XSS 窃取 Bearer Token。
 */

import {
  PERMISSION_OPTIONS,
  buildPluginCategories,
  buildToolCatalogSections,
  sanitizeAccentColor,
  formatAgentUsage,
  overviewTotals,
  parseJsonObject,
  formatArgsPreview,
  formatExactTimestamp,
  formatModelDisplayName,
  formatRelativeTime,
  formatThinkingLabel,
  mergeSlashCommandLists,
  sortSessionsByTime
} from "./formatters.js";
import {
  $,
  copyText,
  createLinCodeLogoSvg,
  createLinCodeWordmarkSvg,
  el,
  renderDiffLinesInto,
  showToast
} from "./markdown.js";
import {
  closeModal,
  getCurrentSelectedModalItem,
  getFilteredModalItems,
  renderModal
} from "./modal-engine.js";
import {
  configureModals,
  downloadExport,
  openAgentsModal,
  openApiKeyModal,
  openCommandsModal,
  openCostModal,
  openDiffModal,
  openDiscoverModal,
  openDoctorModal,
  openHelpModal,
  openHooksModal,
  openInitModal,
  openKeysModal,
  openMcpModal,
  openModelsModal,
  openProviderEditorModal,
  openRagModal,
  openSessionsModal,
  openTasksModal,
  openThinkingModal,
  openToolsModal,
  openTrajectoryModal,
  openUpdateModal,
  handleUpdaterSseEvent,
  refreshUpdaterStatusQuiet,
  refreshSubagentsQuiet
} from "./modals.js";
import {
  configurePromptDock,
  handlePromptDockKey,
  initQuestionDraft,
  renderPromptDock
} from "./prompt-dock.js";
import {
  api,
  clearToken,
  getToken,
  hasActiveDock,
  post,
  setToken,
  state
} from "./state.js";
import {
  configureTranscript,
  isProgrammaticScroll,
  loadHistoryIntoEntries,
  patchStreamingAssistantText,
  patchStreamingReasoningText,
  renderTranscript,
  scheduleTranscriptRender,
  scrollTimelineToBottom,
  toggleAllToolGroups,
  toggleAllToolOutputs,
  updateJumpLatestPill,
  updateLiveProcessTimers
} from "./transcript.js";

configurePromptDock({ onSyncViewMode: syncViewMode });
configureTranscript({ onSyncViewMode: syncViewMode, onRenderSidebar: renderSidebar });
configureModals({
  onRefreshModels: refreshModels,
  onRefreshSessions: refreshSessions,
  onRefreshPlugins: refreshPlugins,
  onReloadCurrentMessages: reloadCurrentMessages,
  onSwitchSession: switchSession,
  onCreateSession: createNewTaskSession,
  onRenderSidebar: renderSidebar,
  onUpdateIndicator: renderSidebarUpdateButton
});

function renderSidebarUpdateButton() {
  const btn = $("sidebar-update-btn");
  if (!btn) return;
  const avail = state.updaterAvailable;
  const job = state.updaterStatus?.job;
  const isRunning = job?.status === "running" || job?.restarting === true;
  const hasUpdate = Boolean(avail?.hasUpdate);
  btn.classList.toggle("hidden", !hasUpdate && !isRunning);
  btn.classList.toggle("is-updating", isRunning);
  if (isRunning) {
    btn.title = job?.restarting ? "更新已完成，正在重启…" : `正在更新：${job?.phase || "处理中…"}`;
  } else if (hasUpdate) {
    btn.title = avail?.summary ? `${avail.summary}（点击查看更新说明）` : "发现新版本，点击查看更新说明";
  }
}

// ── 双态视图切换与共享 InputCard 迁移 ─────────────────────────────

let pluginsViewOpen = false;
let pluginsActiveTab = "all";
let expandedPluginId = null;
let archivedDeleteAllConfirming = false;

function updatePluginsBackButton() {
  const btn = $("plugins-back-btn");
  if (!btn) return;
  btn.replaceChildren();
  btn.classList.toggle("is-running", Boolean(state.isRunning));
  const label = state.isRunning
    ? "← 返回运行中会话"
    : state.entries.length > 0 || hasActiveDock()
      ? "← 返回当前会话"
      : "← 返回工作台";
  if (state.isRunning) {
    btn.append(el("span", "plugins-back-dot"));
  }
  btn.append(el("span", "plugins-back-label", label));
  const titleText = (state.sessionTitle || "").trim();
  if (titleText && (state.isRunning || state.entries.length > 0 || hasActiveDock())) {
    btn.append(el("span", "plugins-back-session truncate", titleText));
  }
}

function closePluginsPage() {
  if (!pluginsViewOpen) return;
  pluginsViewOpen = false;
  syncViewMode();
  renderSessionDrawer();
}

function syncViewMode() {
  updatePluginsBackButton();
  if (pluginsViewOpen) {
    $("welcome-screen")?.classList.add("hidden");
    $("chat-screen")?.classList.add("hidden");
    $("plugins-screen")?.classList.remove("hidden");
    $("nav-plugins-btn")?.classList.add("active");
    return;
  }
  $("plugins-screen")?.classList.add("hidden");
  $("nav-plugins-btn")?.classList.remove("active");

  const showChat = state.entries.length > 0 || hasActiveDock();
  document.body.classList.toggle("view-chat", showChat);
  document.body.classList.toggle("view-welcome", !showChat);
  $("welcome-screen")?.classList.toggle("hidden", showChat);
  $("chat-screen")?.classList.toggle("hidden", !showChat);

  const card = $("input-card");
  const targetSlot = showChat ? $("chat-card-slot") : $("welcome-card-slot");
  if (card && targetSlot && card.parentElement !== targetSlot) {
    const hadFocus = document.activeElement === $("chat-input");
    targetSlot.append(card);
    if (hadFocus) $("chat-input").focus();
  }

  const dockActive = hasActiveDock();
  if (card) card.classList.toggle("hidden", showChat && dockActive);
  $("prompt-dock")?.classList.toggle("hidden", !(showChat && dockActive));

  if (showChat && dockActive) {
    renderPromptDock();
  }
  renderHeaderAndMeta();
}

function renderHeaderAndMeta() {
  document.body.classList.toggle("mode-plan", state.mode === "plan");
  document.body.classList.toggle("mode-build", state.mode !== "plan");

  const modeBtn = $("meta-mode-btn");
  if (modeBtn) modeBtn.textContent = `${state.mode === "plan" ? "Plan" : "Build"} ⌄`;

  const createChevronSvg = (flipped = false) => {
    const ns = "http://www.w3.org/2000/svg";
    const c = document.createElementNS(ns, "svg");
    c.setAttribute("class", `ui-chevron-svg${flipped ? " flipped" : ""}`);
    c.setAttribute("viewBox", "0 0 24 24");
    c.setAttribute("width", "13");
    c.setAttribute("height", "13");
    c.setAttribute("fill", "none");
    c.setAttribute("stroke", "currentColor");
    c.setAttribute("stroke-width", "1.85");
    c.setAttribute("stroke-linecap", "round");
    c.setAttribute("stroke-linejoin", "round");
    c.setAttribute("aria-hidden", "true");
    const cp = document.createElementNS(ns, "path");
    cp.setAttribute("d", "m6 9 6 6 6-6");
    c.append(cp);
    return c;
  };

  const modelBtn = $("meta-model-btn");
  if (modelBtn) {
    const label = state.currentModel?.name ? formatModelDisplayName(state.currentModel.name) : "选择模型";
    const tInfo = formatThinkingLabel(state.currentModel?.thinkingLevel);
    const ns = "http://www.w3.org/2000/svg";
    const spark = document.createElementNS(ns, "svg");
    spark.setAttribute("class", "composer-spark-icon");
    spark.setAttribute("viewBox", "0 0 24 24");
    spark.setAttribute("width", "15");
    spark.setAttribute("height", "15");
    spark.setAttribute("fill", "currentColor");
    spark.setAttribute("aria-hidden", "true");
    const sp = document.createElementNS(ns, "path");
    sp.setAttribute("d", "M12 2 14.6 9.4 22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z");
    spark.append(sp);

    const nodes = [spark, el("span", "composer-model-name", label)];
    if (!tInfo.isDefault) {
      nodes.push(el("span", "composer-model-effort", tInfo.text.replace(/^思考:\s*/, "")));
    }
    nodes.push(createChevronSvg(false));
    modelBtn.replaceChildren(...nodes);
  }

  const thinkingBtn = $("meta-thinking-btn");
  if (thinkingBtn) {
    const info = formatThinkingLabel(state.currentModel?.thinkingLevel);
    thinkingBtn.textContent = info.isDefault ? "强度" : info.text;
  }

  const permBtn = $("meta-perm-btn");
  if (permBtn) {
    const opt = PERMISSION_OPTIONS.find((o) => o.mode === state.permissionMode) ?? PERMISSION_OPTIONS[0];
    permBtn.className = `composer-ghost-btn perm-badge perm-${opt.mode}`;
    const ns = "http://www.w3.org/2000/svg";
    const shield = document.createElementNS(ns, "svg");
    shield.setAttribute("class", "composer-shield-icon");
    shield.setAttribute("viewBox", "0 0 24 24");
    shield.setAttribute("width", "14");
    shield.setAttribute("height", "14");
    shield.setAttribute("fill", "none");
    shield.setAttribute("stroke", "currentColor");
    shield.setAttribute("stroke-width", "1.9");
    shield.setAttribute("stroke-linecap", "round");
    shield.setAttribute("stroke-linejoin", "round");
    shield.setAttribute("aria-hidden", "true");
    const shPath = document.createElementNS(ns, "path");
    shPath.setAttribute("d", "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z");
    shield.append(shPath);
    permBtn.replaceChildren(
      shield,
      el("span", "", opt.label),
      createChevronSvg(Boolean(state.permOpen))
    );
  }

  const welcomeVer = $("welcome-version");
  if (welcomeVer) {
    welcomeVer.textContent = state.version ? `v${state.version}` : "";
  }
  const footerVer = $("welcome-footer-version");
  if (footerVer) footerVer.textContent = state.version ? `v${state.version}` : "";
  const toolsCount = $("welcome-tools-count");
  if (toolsCount) toolsCount.textContent = `${state.toolNames.length} 个工具已加载`;
  const cwdName = state.cwd ? state.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || state.cwd : "当前工作区";
  if ($("welcome-cwd")) {
    $("welcome-cwd").textContent = cwdName;
    $("welcome-cwd").title = state.cwd || "";
  }
  if ($("sidebar-workspace-name")) {
    $("sidebar-workspace-name").textContent = cwdName;
    $("sidebar-workspace-name").title = state.cwd || "";
  }
  if ($("status-cwd")) $("status-cwd").textContent = state.cwd || "";

  const headerTitle = $("header-session-title");
  if (headerTitle) {
    headerTitle.textContent = state.sessionTitle || (state.sessionId ? `会话 ${state.sessionId.slice(0, 8)}` : "新任务");
  }
  const headerStatus = $("header-status-pill");
  if (headerStatus) {
    if (hasActiveDock()) {
      headerStatus.textContent = "等待确认";
      headerStatus.classList.remove("hidden");
    } else if (state.isRunning) {
      headerStatus.textContent = "执行中";
      headerStatus.classList.remove("hidden");
    } else {
      headerStatus.classList.add("hidden");
    }
  }

  const statusRight = $("status-right");
  if (statusRight) {
    statusRight.textContent = state.isRunning ? "任务执行中" : "";
  }
  updatePluginsBackButton();

  const sendBtn = $("send-btn");
  if (sendBtn) {
    sendBtn.classList.toggle("running", state.isRunning);
    sendBtn.title = state.isRunning ? "停止当前任务" : "发送";
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "17");
    svg.setAttribute("height", "17");
    svg.setAttribute("aria-hidden", "true");
    if (state.isRunning) {
      svg.setAttribute("fill", "currentColor");
      const rect = document.createElementNS(ns, "rect");
      rect.setAttribute("x", "6.5");
      rect.setAttribute("y", "6.5");
      rect.setAttribute("width", "11");
      rect.setAttribute("height", "11");
      rect.setAttribute("rx", "2");
      svg.append(rect);
    } else {
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "2.2");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      const p1 = document.createElementNS(ns, "path");
      p1.setAttribute("d", "M5 12h14");
      const p2 = document.createElementNS(ns, "path");
      p2.setAttribute("d", "m12 5 7 7-7 7");
      svg.append(p1, p2);
    }
    sendBtn.replaceChildren(svg);
  }
  const chatInput = $("chat-input");
  if (chatInput) {
    const isChat = document.body.classList.contains("view-chat");
    chatInput.placeholder = state.isRunning
      ? "正在执行… 点击右侧按钮可停止"
      : isChat
        ? "继续输入任务，@ 引用文件…"
        : "描述你的任务，或使用 @ 引用文件…";
  }
}

function setWelcomeNotice(text, kind = "info") {
  const node = $("welcome-notice");
  if (!node) return;
  if (!text) {
    node.classList.add("hidden");
    return;
  }
  node.className = `welcome-notice ${kind}`;
  node.textContent = text;
}

function setStatusMsg(text) {
  const node = $("status-msg");
  if (node) node.textContent = text || "";
}

function setConnection(online) {
  const dot = $("conn-dot");
  if (!dot) return;
  dot.classList.toggle("online", online);
  dot.classList.toggle("offline", !online);
  dot.title = online ? "SSE 已连接" : "SSE 重连中…";
}

function syncDesktopRunningState() {
  try {
    const anyRunning = Boolean(state.isRunning || (state.runningSessionIds && state.runningSessionIds.size > 0));
    window.chrome?.webview?.postMessage({ type: "lincode:desktop-state", isRunning: anyRunning });
  } catch {
    /* 非桌面宿主环境忽略 */
  }
}

function setRunning(running) {
  state.isRunning = running;
  if (state.sessionId) {
    if (running) state.runningSessionIds.add(state.sessionId);
    else state.runningSessionIds.delete(state.sessionId);
  }
  const bar = $("pulse-bar");
  clearInterval(state.pulseTimer);
  if (running) {
    state.turnStartMs = state.turnStartMs || Date.now();
    if (bar) bar.classList.remove("hidden");
    state.pulseTimer = setInterval(() => {
      state.pulseFrame = (state.pulseFrame + 1) % 12;
      const pos = state.pulseFrame <= 6 ? state.pulseFrame : 12 - state.pulseFrame;
      if (bar) {
        bar.textContent = `${"·".repeat(pos)}■■${"·".repeat(6 - pos)}`;
      }
      if (state.pulseFrame % 6 === 0) {
        updateLiveProcessTimers();
        updateAgentClocks();
        renderOverviewTelemetry();
      }
    }, 110);
  } else {
    if (bar) bar.classList.add("hidden");
  }
  renderHeaderAndMeta();
  renderOverviewTelemetry();
  renderSessionDrawer();
  syncDesktopRunningState();
}

// ── 工具显示与 Transcript 1:1 渲染（由 transcript.js 提供） ───────

// ── 右侧边栏 1:1 渲染（renderRightSidebar） ──────────────────────

function renderSidebar() {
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
      stepsEl.append(el("div", "dim-text", "  暂无任务拆解"));
    } else {
      for (const st of steps) {
        const icon = st.status === "done" ? "✓" : st.status === "in_progress" ? "▸" : st.status === "failed" ? "✗" : st.status === "skipped" ? "–" : "○";
        const row = el("div", `sb-step ${st.status}`);
        row.append(el("span", "sb-step-icon", icon), el("span", "", st.title));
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
    const runs = state.subagents ?? [];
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
        const icon = r.status === "running" || r.status === "queued" ? "▸" : r.status === "completed" ? "✓" : "✗";
        const cls = r.status === "running" || r.status === "queued" ? "in_progress" : r.status === "completed" ? "done" : "failed";
        const row = el("div", `sb-step ${cls}`);
        row.append(
          el("span", "sb-step-icon", r.needsRevision ? "↻" : icon),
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
    listEl.append(el("div", "dim-text", "  暂无文件修改"));
    diffBox.classList.add("hidden");
    return;
  }

  state.selectedFileIndex = Math.max(0, Math.min(ordered.length - 1, state.selectedFileIndex));
  for (let i = 0; i < ordered.length; i++) {
    const ch = ordered[i];
    const row = el("div", `sb-file-row${i === state.selectedFileIndex ? " selected" : ""}`);
    const nameWrap = el("span", "sb-file-name", `${i === state.selectedFileIndex ? "▸ " : "  "}${ch.path}`);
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

// ── 斜杠命令菜单 & @文件自动补全 ──────────────────────────────────
function getMergedSlashCommands(query = "") {
  return mergeSlashCommandLists(state.serverCommands, query);
}

function getAtMentionMatch(text, cursorPos) {
  const before = text.slice(0, cursorPos);
  const m = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]*)$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  const atIdx = before.length - query.length - 1;
  return { query, start: atIdx, end: cursorPos };
}

const SLASH_ARG_DESC = {
  on: "开启",
  off: "关闭",
  status: "查看当前状态",
  detect: "自动探测路径",
  set: "设置自定义路径",
  clear: "清除已保存配置",
  md: "导出为 Markdown",
  json: "导出为 JSON",
  initial: "恢复默认设置",
  rely: "更新 LinCode 框架依赖"
};

function parseSlashUsageArgs(cmd) {
  const usage = String(cmd?.usage || "").trim();
  const cmdName = String(cmd?.name || "").trim();
  if (!usage || !cmdName) {
    return { hasArgs: false, enumOptions: [], usageText: cmdName };
  }
  const rest = usage.startsWith(cmdName) ? usage.slice(cmdName.length).trim() : "";
  if (!rest) {
    return { hasArgs: false, enumOptions: [], usageText: usage };
  }
  const bracketMatch = rest.match(/^\[([^\]]+)\]/);
  const enumOptions = [];
  if (bracketMatch && bracketMatch[1].includes("|")) {
    for (const rawPart of bracketMatch[1].split("|")) {
      const display = rawPart.trim();
      if (!display) continue;
      const spaceIdx = display.indexOf(" ");
      const value = spaceIdx === -1 ? display : display.slice(0, spaceIdx);
      const needsMore = spaceIdx !== -1 || display.includes("<");
      enumOptions.push({
        value,
        display,
        needsMore,
        description: SLASH_ARG_DESC[value.toLowerCase()] || (needsMore ? `带参数：${display}` : `选项：${display}`)
      });
    }
  }
  return { hasArgs: true, enumOptions, usageText: usage };
}

function applyAutocompleteSelection(chosen, submitIfSlash = false) {
  const input = $("chat-input");
  if (!chosen || !input) return;
  if (state.popupKind === "mention" && state.mentionRange) {
    const val = input.value;
    const before = val.slice(0, state.mentionRange.start);
    const after = val.slice(state.mentionRange.end);
    const inserted = `${chosen.name} `;
    input.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    input.setSelectionRange(nextPos, nextPos);
    autoResizeInput();
    closeSlashPopup();
    input.focus();
    return;
  }
  if (state.popupKind === "slash_arg") {
    input.value = `${chosen.cmdName} ${chosen.name}${chosen.needsMore ? " " : ""}`;
    autoResizeInput();
    closeSlashPopup();
    input.focus();
    return;
  }
  const argInfo = parseSlashUsageArgs(chosen);
  if (submitIfSlash && !argInfo.hasArgs) {
    closeSlashPopup();
    input.value = "";
    autoResizeInput();
    void runSlashCommand(chosen.name);
    return;
  }
  input.value = argInfo.hasArgs ? `${chosen.name} ` : chosen.name;
  autoResizeInput();
  if (argInfo.hasArgs) {
    updateSlashPopupFromInput();
  } else {
    closeSlashPopup();
  }
  input.focus();
}

function updateSlashPopupFromInput() {
  const input = $("chat-input");
  const val = input.value;
  clearTimeout(state.mentionFetchTimer);

  if (val.startsWith("/") && !val.includes("\n")) {
    const firstSpace = val.indexOf(" ");
    if (firstSpace === -1) {
      state.popupKind = "slash";
      state.slashArgMeta = null;
      state.mentionRange = null;
      state.slashItems = getMergedSlashCommands(val);
      state.slashOpen = state.slashItems.length > 0;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
      return;
    }
    const cmdName = val.slice(0, firstSpace).toLowerCase();
    const argRest = val.slice(firstSpace + 1);
    const matchedCmd = getMergedSlashCommands("/").find((c) => c.name.toLowerCase() === cmdName);
    if (!matchedCmd) {
      closeSlashPopup();
      return;
    }
    const argInfo = parseSlashUsageArgs(matchedCmd);
    if (!argInfo.hasArgs) {
      closeSlashPopup();
      return;
    }
    state.mentionRange = null;
    if (argInfo.enumOptions.length > 0 && !argRest.includes(" ")) {
      const needle = argRest.trim().toLowerCase();
      const filtered = argInfo.enumOptions.filter((o) => !needle || o.value.toLowerCase().startsWith(needle));
      state.popupKind = "slash_arg";
      state.slashArgMeta = {
        cmd: matchedCmd,
        usageText: argInfo.usageText,
        unmatched: filtered.length === 0 && needle !== ""
      };
      state.slashItems = filtered.map((opt) => ({
        name: opt.value,
        display: opt.display,
        needsMore: opt.needsMore,
        description: opt.description,
        cmdName: matchedCmd.name
      }));
      state.slashOpen = true;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
      return;
    }
    state.popupKind = "slash_hint";
    state.slashArgMeta = {
      cmd: matchedCmd,
      usageText: argInfo.usageText,
      unmatched: false
    };
    state.slashItems = [];
    state.slashOpen = true;
    state.slashSelectedIdx = 0;
    renderSlashPopup();
    return;
  }

  const cursorPos = typeof input.selectionStart === "number" ? input.selectionStart : val.length;
  const mention = getAtMentionMatch(val, cursorPos);
  if (!mention) {
    closeSlashPopup();
    return;
  }

  state.popupKind = "mention";
  state.mentionRange = { start: mention.start, end: mention.end };
  state.mentionFetchTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/files?q=${encodeURIComponent(mention.query)}&limit=16`);
      if (state.popupKind !== "mention") return;
      state.slashItems = (data.files ?? []).map((relPath) => ({
        name: `@${relPath}`,
        description: "引用工作区文件上下文"
      }));
      state.slashOpen = state.slashItems.length > 0;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
    } catch {
      closeSlashPopup();
    }
  }, 60);
}

function closeSlashPopup() {
  clearTimeout(state.mentionFetchTimer);
  state.slashOpen = false;
  state.mentionRange = null;
  state.popupKind = "slash";
  $("slash-popup")?.classList.add("hidden");
}

const SLASH_CMD_META = {
  "/plan": { group: "模式", label: "计划", icon: ["M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2", "M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2Z", "M9 12h6", "M9 16h4"] },
  "/build": { group: "模式", label: "构建", icon: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"] },
  "/new": { group: "指令", label: "新会话", icon: ["M12 5v14", "M5 12h14"] },
  "/fork": { group: "指令", label: "分叉", icon: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M18 9a9 9 0 0 1-9 9"] },
  "/compact": { group: "指令", label: "压缩", icon: ["M4 14h6v6", "M20 10h-6V4", "m14 10 7-7", "m3 21 7-7"] },
  "/perm": { group: "指令", label: "权限", icon: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"] },
  "/models": { group: "指令", label: "模型", icon: ["M12 2 14.6 9.4 22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z"] },
  "/thinking": { group: "指令", label: "思考强度", icon: ["M12 3a6 6 0 0 0-3 11.2V17a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-2.8A6 6 0 0 0 12 3Z", "M9 21h6"] },
  "/sessions": { group: "指令", label: "会话管理", icon: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"] },
  "/tasks": { group: "工具", label: "任务进度", icon: ["m9 11 3 3L22 4", "M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"] },
  "/diff": { group: "工具", label: "文件变更", icon: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M12 18v-6", "M9 15h6"] },
  "/plugins": { group: "工具", label: "插件中心", icon: ["M12 2v4", "M12 18v4", "m4.93 4.93 2.83 2.83", "m16.24 16.24 2.83 2.83", "M2 12h4", "M18 12h4"] },
  "/tools": { group: "工具", label: "工具列表", icon: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"] },
  "/doctor": { group: "工具", label: "环境自检", icon: ["M22 12h-4l-3 9L9 3l-3 9H2"] },
  "/help": { group: "工具", label: "帮助", icon: ["M12 17h.01", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z"] },
  "/clear": { group: "指令", label: "清屏", icon: ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"] }
};

function renderSlashPopup() {
  const popup = $("slash-popup");
  if (!popup) return;
  if (!state.slashOpen || state.slashItems.length === 0) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren();

  if (state.popupKind === "mention") {
    popup.append(el("div", "slash-group-title", "工作区文件"));
    state.slashItems.forEach((item, idx) => {
      const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
      row.type = "button";
      const left = el("div", "slash-item-left");
      left.append(
        makeSvgPaths(["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"], 14),
        el("span", "slash-label", item.name)
      );
      row.append(left, el("span", "slash-desc", item.description));
      row.addEventListener("click", () => applyAutocompleteSelection(item, false));
      popup.append(row);
    });
    return;
  }

  if (state.popupKind === "slash_arg" || state.popupKind === "slash_hint") {
    const meta = state.slashArgMeta;
    const headerText = meta?.unmatched
      ? `未匹配可选参数 · 用法：${meta.usageText}`
      : `参数提示 · ${meta?.usageText || ""}`;
    popup.append(el("div", `slash-group-title${meta?.unmatched ? " slash-arg-warn" : ""}`, headerText));
    if (state.popupKind === "slash_hint") {
      popup.append(el("div", "slash-hint-row", meta?.cmd?.description || "输入参数后按回车执行"));
      return;
    }
    state.slashItems.forEach((item, idx) => {
      const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
      row.type = "button";
      const left = el("div", "slash-item-left");
      left.append(
        el("span", "slash-label", item.display || item.name),
        el("span", "slash-slug", item.cmdName)
      );
      row.append(left, el("span", "slash-desc", item.description || ""));
      row.addEventListener("click", () => applyAutocompleteSelection(item, false));
      popup.append(row);
    });
    return;
  }

  // 分组命令候选（图标 + 中文名 + 弱化英文命令 + 右侧说明）
  let lastGroup = "";
  state.slashItems.forEach((item, idx) => {
    const meta = SLASH_CMD_META[item.name] || { group: "其他", label: item.name.replace(/^\//, ""), icon: ["M4 17 10 11 4 5", "M12 19h8"] };
    if (meta.group !== lastGroup) {
      lastGroup = meta.group;
      popup.append(el("div", "slash-group-title", meta.group));
    }
    const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
    row.type = "button";
    const left = el("div", "slash-item-left");
    left.append(
      makeSvgPaths(meta.icon, 15),
      el("span", "slash-label", meta.label),
      el("span", "slash-slug", item.name.replace(/^\//, ""))
    );
    row.append(left, el("span", "slash-desc", item.description || ""));
    row.addEventListener("click", () => applyAutocompleteSelection(item, false));
    popup.append(row);
  });
}

function togglePermPopup(force) {
  state.permOpen = force !== undefined ? force : !state.permOpen;
  if (state.permOpen) {
    closeSlashPopup();
    const curIdx = PERMISSION_OPTIONS.findIndex((o) => o.mode === state.permissionMode);
    state.permSelectedIdx = curIdx >= 0 ? curIdx : 0;
  }
  renderPermPopup();
  renderHeaderAndMeta();
}

function renderPermPopup() {
  const popup = $("perm-popup");
  if (!popup) return;
  if (!state.permOpen) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren(el("div", "perm-popup-title", "权限档位"));
  PERMISSION_OPTIONS.forEach((opt, idx) => {
    const active = opt.mode === state.permissionMode;
    const row = el("button", `perm-option${active ? " active" : ""}${idx === state.permSelectedIdx ? " selected" : ""}`);
    row.type = "button";
    const left = el("div", "perm-opt-body");
    const top = el("div", "perm-opt-top");
    top.append(el("span", "perm-opt-label", opt.label));
    if (opt.badge) top.append(el("span", "perm-opt-badge", opt.badge));
    left.append(top, el("div", "perm-opt-desc", opt.description));
    row.append(left);
    if (active) {
      const check = el("span", "perm-opt-check", "✓");
      row.append(check);
    }
    row.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      togglePermPopup(false);
      await setPermissionMode(opt.mode);
    });
    popup.append(row);
  });
}

// ── 统一居中模态弹窗体系（由 modal-engine.js + modals.js 提供） ──

async function runSlashCommand(rawLine) {
  const trimmed = rawLine.trim();
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/plan") {
    await setRuntimeMode("plan");
    showToast("已切换至 Plan 只读规划模式");
    return;
  }
  if (cmd === "/build") {
    await setRuntimeMode("build");
    showToast("已切换至 Build 读写构建模式");
    return;
  }
  if (cmd === "/models" || cmd === "/model") {
    await openSettingsModal("models");
    return;
  }
  if (cmd === "/thinking" || cmd === "/think") {
    await openThinkingModal();
    return;
  }
  if (cmd === "/sessions" && !arg) {
    await openSessionsModal();
    return;
  }
  if (cmd === "/new") {
    await createNewTaskSession();
    return;
  }
  if (cmd === "/fork") {
    const res = await post(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {});
    showToast(`已分叉新会话 ${res.sessionId}`);
    await refreshSessions();
    await reloadCurrentMessages();
    return;
  }
  if (cmd === "/compact") {
    try {
      const res = await post("/api/compact", { instructions: arg || undefined, force: true });
      showToast(res.compacted ? `已压缩 ${res.compactedMessages} 条消息 (${res.beforeTokens}→${res.afterTokens})` : "无需压缩");
      await refreshState();
    } catch (err) {
      showToast(`压缩失败: ${err.message}`, "error");
    }
    return;
  }
  if (cmd === "/tasks") { openTasksModal(); return; }
  if (cmd === "/diff") { openDiffModal(0); return; }
  if (cmd === "/keys" || cmd === "/shortcuts") { openKeysModal(); return; }
  if (cmd === "/help") { openHelpModal(); return; }
  if (cmd === "/trajectory" || cmd === "/trace") { await openTrajectoryModal(); return; }
  if (cmd === "/cost") { await openCostModal(); return; }
  if (cmd === "/doctor") { await openDoctorModal(); return; }
  if (cmd === "/update" || cmd === "/updata") {
    const sub = arg.toLowerCase();
    if (!sub || sub === "check" || sub === "status" || sub === "rely" || sub === "apply") {
      await openUpdateModal(sub || "check");
      return;
    }
  }
  if (cmd === "/init" && !arg) { await openInitModal(); return; }
  if (cmd === "/tools") { await openPluginsPage("tools"); return; }
  if (cmd === "/plugins") { await openPluginsPage("all"); return; }
  if (cmd === "/mcp" && !arg) { await openMcpModal(); return; }
  if (cmd === "/hooks") { await openHooksModal(); return; }
  if (cmd === "/commands" && !arg) { await openCommandsModal(); return; }
  if (cmd === "/rag") { await openRagModal(arg); return; }
  if (cmd === "/agents") { await openAgentsModal(); return; }
  if (cmd === "/perm") { togglePermPopup(true); return; }
  if (cmd === "/clear") {
    state.entries = [];
    renderTranscript();
    return;
  }

  // 兜底转发给 CommandRegistry（如自定义插件注册的斜杠命令或带参 /mcp）
  try {
    const res = await post("/api/commands/execute", { line: trimmed });
    if (!res.handled) {
      showToast(`未知命令: ${cmd}`, "error");
      return;
    }
    if (res.action === "prompt" && typeof res.prompt === "string" && res.prompt.trim() !== "") {
      await post("/api/chat/turn", { input: res.prompt });
      setRunning(true);
      return;
    }
    const outputLines = res.lines ?? [];
    if (state.entries.length === 0) {
      if (outputLines.length > 0) {
        const hasError = outputLines.some((l) => l.kind === "error");
        const hasWarn = outputLines.some((l) => l.kind === "warn");
        const joined = outputLines.map((l) => l.text).join("\n");
        setWelcomeNotice(joined, hasError ? "error" : hasWarn ? "warn" : "info");
      }
    } else {
      for (const l of outputLines) {
        state.entries.push({ kind: "note", level: l.kind === "error" ? "error" : l.kind === "warn" ? "warn" : "", text: l.text });
      }
    }
    if (res.action === "clear") state.entries = [];
    renderTranscript();
  } catch (err) {
    showToast(`命令执行失败: ${err.message}`, "error");
  }
}

// ── 数据刷新与 SSE 订阅 ──────────────────────────────────────────
let stateRequest = 0;
let sessionSwitchSeq = 0;
let switchingSession = false;
const MAX_IDLE_SESSION_CACHE = 20;

function trimSessionCache() {
  if (state.sessionCache.size <= MAX_IDLE_SESSION_CACHE) return;
  const idleKeys = [];
  for (const key of state.sessionCache.keys()) {
    if (key !== state.sessionId && !state.runningSessionIds.has(key)) {
      idleKeys.push(key);
    }
  }
  while (state.sessionCache.size > MAX_IDLE_SESSION_CACHE && idleKeys.length > 0) {
    state.sessionCache.delete(idleKeys.shift());
  }
}

function saveCurrentSessionSnapshot() {
  if (!state.sessionId) return;
  const chatInput = $("chat-input");
  const draftText = chatInput ? String(chatInput.value || "") : "";
  state.sessionCache.set(state.sessionId, {
    entries: state.entries,
    sessionTitle: state.sessionTitle,
    turnStartMs: state.turnStartMs,
    turnStepTokens: state.turnStepTokens || 0,
    sessionTotalTokens: state.sessionTotalTokens || 0,
    sessionElapsedMs: state.sessionElapsedMs || 0,
    lastTokens: state.lastTokens || 0,
    optimisticTurnPending: Boolean(state.optimisticTurnPending),
    taskPlan: state.taskPlan ?? { steps: [], updatedAt: "" },
    fileDiffs: state.fileDiffs ?? [],
    collapsedToolGroups: new Set(state.collapsedToolGroups),
    expandedToolGroups: new Set(state.expandedToolGroups),
    draftText
  });
  trimSessionCache();
}

function restoreSessionDraft(sid) {
  const chatInput = $("chat-input");
  if (!chatInput) return;
  const draft = state.sessionCache.get(sid)?.draftText ?? "";
  chatInput.value = draft;
  autoResizeInput();
}

function restoreSessionSnapshot(sid) {
  const snap = state.sessionCache.get(sid);
  if (!snap) return false;
  state.entries = snap.entries ?? [];
  state.sessionTitle = snap.sessionTitle ?? "";
  state.turnStartMs = snap.turnStartMs ?? 0;
  state.turnStepTokens = snap.turnStepTokens ?? 0;
  state.sessionTotalTokens = snap.sessionTotalTokens ?? 0;
  state.sessionElapsedMs = snap.sessionElapsedMs ?? 0;
  state.lastTokens = snap.lastTokens ?? 0;
  state.optimisticTurnPending = Boolean(snap.optimisticTurnPending);
  state.taskPlan = snap.taskPlan ?? { steps: [], updatedAt: "" };
  state.fileDiffs = snap.fileDiffs ?? [];
  state.collapsedToolGroups = snap.collapsedToolGroups instanceof Set ? new Set(snap.collapsedToolGroups) : new Set();
  state.expandedToolGroups = snap.expandedToolGroups instanceof Set ? new Set(snap.expandedToolGroups) : new Set();
  return true;
}

function syncPendingDockForCurrentSession() {
  const sid = state.sessionId;
  state.pendingApprovals = (state.allPendingApprovals ?? []).filter((a) => !a.sessionId || a.sessionId === sid);
  state.pendingQuestions = (state.allPendingQuestions ?? []).filter((q) => !q.sessionId || q.sessionId === sid);
  if (state.pendingQuestions.length > 0) {
    const firstQ = state.pendingQuestions[0];
    if (!state.questionDraft || state.questionDraft.questionId !== firstQ.questionId) {
      initQuestionDraft(firstQ);
    }
  } else {
    state.questionDraft = null;
  }
}

function selectSession(id) {
  if (id === state.sessionId) return;
  if (state.sessionId !== "") {
    stateRequest++;
  }
  if (state.modal?.kind === "agents" || state.modal?.kind === "agent-detail") closeModal();
  state.sessionId = id;
  if (Array.isArray(state.sessions) && state.sessions.length > 0) {
    state.sessions = state.sessions.map((s) => ({ ...s, active: s.sessionId === id }));
  }
  syncPendingDockForCurrentSession();
  state.subagents = [];
  state.subagentBudget = null;
  renderSidebar();
  renderSessionDrawer();
}
async function refreshState() {
  const request = ++stateRequest;
  const data = await api("/api/state");
  if (request !== stateRequest) return;
  state.version = data.version || state.version;
  state.cwd = data.cwd || state.cwd;
  if (state.cwd) recordCurrentWorkspace(state.cwd);
  selectSession(data.sessionId || "");
  state.mode = data.mode || "build";
  state.permissionMode = data.permissionMode || "ask";
  state.toolNames = data.toolNames ?? [];
  state.currentModel = data.model;
  state.taskPlan = data.taskPlan ?? { steps: [], updatedAt: "" };
  state.fileDiffs = data.fileDiffs ?? [];
  state.subagents = data.subagents ?? [];
  state.subagentBudget = data.subagentBudget ?? null;
  state.plugins = data.plugins ?? [];
  if (data.brand && typeof data.brand === "object") {
    applyBrand(data.brand);
  }
  state.panels = data.panels ?? [];
  state.settingsSections = data.settingsSections ?? [];
  state.runningSessionIds = new Set(Array.isArray(data.runningSessionIds) ? data.runningSessionIds : []);
  state.pendingApprovalSessionIds = new Set(
    Array.isArray(data.pendingApprovalSessionIds) ? data.pendingApprovalSessionIds : []
  );
  state.pendingQuestionSessionIds = new Set(
    Array.isArray(data.pendingQuestionSessionIds) ? data.pendingQuestionSessionIds : []
  );
  state.pendingApprovals = data.pendingApprovals ?? [];
  state.pendingQuestions = data.pendingQuestions ?? [];
  state.allPendingApprovals = [
    ...(state.allPendingApprovals ?? []).filter(
      (a) => a.sessionId && a.sessionId !== state.sessionId && state.pendingApprovalSessionIds.has(a.sessionId)
    ),
    ...state.pendingApprovals
  ];
  state.allPendingQuestions = [
    ...(state.allPendingQuestions ?? []).filter(
      (q) => q.sessionId && q.sessionId !== state.sessionId && state.pendingQuestionSessionIds.has(q.sessionId)
    ),
    ...state.pendingQuestions
  ];
  syncPendingDockForCurrentSession();
  if (data.contextPressure) {
    state.maxContextTokens = data.contextPressure.maxContextTokens || 128000;
    state.contextTokens = data.contextPressure.estimatedTokens ?? 0;
  } else {
    state.contextTokens = 0;
  }
  if (data.uiPrefs && typeof data.uiPrefs === "object") {
    if (data.uiPrefs.archivedSessions && typeof data.uiPrefs.archivedSessions === "object") {
      state.archivedSessionsMap = data.uiPrefs.archivedSessions;
      try {
        localStorage.setItem(ARCHIVED_SESSIONS_KEY, JSON.stringify(state.archivedSessionsMap));
      } catch { /* ignore */ }
    }
    const root = document.documentElement;
    if (typeof data.uiPrefs.leftSidebarWidth === "number" && data.uiPrefs.leftSidebarWidth >= 180 && data.uiPrefs.leftSidebarWidth <= 460) {
      root.style.setProperty("--sidebar-width", `${data.uiPrefs.leftSidebarWidth}px`);
    }
    if (typeof data.uiPrefs.rightSidebarWidth === "number" && data.uiPrefs.rightSidebarWidth >= 280 && data.uiPrefs.rightSidebarWidth <= 640) {
      root.style.setProperty("--review-width", `${data.uiPrefs.rightSidebarWidth}px`);
    }
  }
  setRunning(Boolean(data.isRunning));
  renderHeaderAndMeta();
  renderSidebar();
  renderSessionDrawer();
  syncViewMode();
}

let sessionsRequest = 0;
async function refreshSessions() {
  const request = ++sessionsRequest;
  try {
    const data = await api("/api/sessions");
    if (request !== sessionsRequest) return;
    const activeId = data.currentSessionId || state.sessionId;
    if (Array.isArray(data.runningSessionIds)) {
      state.runningSessionIds = new Set(data.runningSessionIds);
    }
    if (data.currentSessionId && data.currentSessionId !== state.sessionId && !switchingSession) {
      saveCurrentSessionSnapshot();
      selectSession(data.currentSessionId);
      restoreSessionDraft(data.currentSessionId);
      void refreshState();
    }
    state.sessions = (data.sessions ?? []).map((s) => ({ ...s, active: s.sessionId === activeId }));
    state.sessionsLoaded = true;
    renderSessionDrawer();
    syncDesktopRunningState();
  } catch {
    state.sessionsLoaded = true;
    renderSessionDrawer();
  }
}

function makeSvgPaths(paths, size = 14) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.85");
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

function closeContextMenu() {
  const menu = $("context-menu");
  if (!menu) return;
  menu.classList.add("hidden");
  menu.replaceChildren();
}

function openContextMenu(anchorOrPoint, items) {
  const menu = $("context-menu");
  if (!menu) return;
  menu.replaceChildren();
  for (const item of items) {
    if (item.divider) {
      menu.append(el("div", "context-menu-divider"));
      continue;
    }
    const btn = el("button", `context-menu-item${item.danger ? " danger" : ""}`);
    btn.type = "button";
    btn.setAttribute("role", "menuitem");
    if (Array.isArray(item.iconPaths)) {
      btn.append(makeSvgPaths(item.iconPaths, 14));
    }
    btn.append(el("span", "", item.label));
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeContextMenu();
      void item.onClick?.();
    });
    menu.append(btn);
  }
  menu.classList.remove("hidden");
  const rect = anchorOrPoint instanceof Element
    ? anchorOrPoint.getBoundingClientRect()
    : { left: anchorOrPoint.x, right: anchorOrPoint.x, top: anchorOrPoint.y, bottom: anchorOrPoint.y };
  const menuRect = menu.getBoundingClientRect();
  let left = anchorOrPoint instanceof Element ? rect.left : rect.left;
  let top = anchorOrPoint instanceof Element ? rect.bottom + 4 : rect.top;
  if (left + menuRect.width > window.innerWidth - 12) {
    left = Math.max(12, window.innerWidth - menuRect.width - 12);
  }
  if (top + menuRect.height > window.innerHeight - 12) {
    top = Math.max(12, rect.top - menuRect.height - 4);
  }
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
}

const SAVED_WORKSPACES_KEY = "lincode-saved-workspaces";

function readSavedWorkspaces() {
  try {
    const raw = localStorage.getItem(SAVED_WORKSPACES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((p) => typeof p === "string" && p.trim() !== "") : [];
  } catch {
    return [];
  }
}

function recordCurrentWorkspace(cwd) {
  if (!cwd || typeof cwd !== "string" || !cwd.trim()) return;
  const normalized = cwd.trim().replace(/[\\/]+$/, "");
  const list = readSavedWorkspaces().filter((p) => p.toLowerCase() !== normalized.toLowerCase());
  list.unshift(normalized);
  try {
    localStorage.setItem(SAVED_WORKSPACES_KEY, JSON.stringify(list.slice(0, 12)));
  } catch {
    /* ignore */
  }
  renderSavedWorkspacesList();
}

function workspaceBasename(p) {
  return String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

function requestSwitchWorkspace(targetPath) {
  const desktopWebView = window.chrome?.webview;
  if (!desktopWebView) {
    const bName = state.brand?.productName || "LinCode";
    const bCli = state.brand?.cliCommand || "lincode";
    showToast(`请在 ${bName} 桌面端窗口中切换工作区，或在目标目录运行 ${bCli} --web`);
    return;
  }
  if (targetPath) {
    desktopWebView.postMessage({ type: "lincode:desktop-switch-workspace", path: targetPath });
  } else {
    desktopWebView.postMessage({ type: "lincode:desktop-pick-workspace" });
  }
}

function renderSavedWorkspacesList() {
  const container = $("saved-workspaces-list");
  if (!container) return;
  container.replaceChildren();
  const currentNorm = (state.cwd || "").trim().replace(/[\\/]+$/, "").toLowerCase();
  const others = readSavedWorkspaces().filter((p) => p.toLowerCase() !== currentNorm);
  for (const wsPath of others) {
    const btn = el("button", "saved-ws-btn");
    btn.type = "button";
    btn.title = wsPath;
    btn.append(
      makeSvgPaths(["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"], 14),
      el("span", "truncate", workspaceBasename(wsPath))
    );
    btn.addEventListener("click", () => requestSwitchWorkspace(wsPath));
    container.append(btn);
  }
}

function openWorkspaceMenu(anchorEl) {
  const currentNorm = (state.cwd || "").trim().replace(/[\\/]+$/, "").toLowerCase();
  const saved = readSavedWorkspaces();
  const items = saved.map((wsPath) => ({
    label: `${workspaceBasename(wsPath)}${wsPath.toLowerCase() === currentNorm ? "  ✓" : ""}`,
    iconPaths: ["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
    onClick: () => {
      if (wsPath.toLowerCase() !== currentNorm) {
        requestSwitchWorkspace(wsPath);
      }
    }
  }));
  if (items.length > 0) items.push({ divider: true });
  items.push({
    label: "选择本地文件夹…",
    iconPaths: ["M12 5v14", "M5 12h14"],
    onClick: () => requestSwitchWorkspace(null)
  });
  openContextMenu(anchorEl, items);
}

const ARCHIVED_SESSIONS_KEY = "lincode-archived-sessions";

function getArchiveScopeKey() {
  return (state.cwd || "default").trim().toLowerCase();
}

function readArchiveMap() {
  if (state.archivedSessionsMap && typeof state.archivedSessionsMap === "object") {
    return state.archivedSessionsMap;
  }
  try {
    const raw = localStorage.getItem(ARCHIVED_SESSIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function getArchivedSessionSet() {
  const map = readArchiveMap();
  const list = map[getArchiveScopeKey()];
  return new Set(Array.isArray(list) ? list : []);
}

function saveArchivedSessionSet(set) {
  const map = { ...readArchiveMap() };
  map[getArchiveScopeKey()] = [...set];
  state.archivedSessionsMap = map;
  try {
    localStorage.setItem(ARCHIVED_SESSIONS_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
  void post("/api/ui-prefs", { archivedSessions: map }).catch(() => {});
}

async function archiveSessionById(sessionId) {
  const set = getArchivedSessionSet();
  set.add(sessionId);
  saveArchivedSessionSet(set);
  renderSessionDrawer();

  if (state.sessionId === sessionId) {
    // 若归档的是当前活跃会话，自动切换到最新未归档会话或新建空白任务
    const remaining = state.sessions.find((s) => s.sessionId !== sessionId && !set.has(s.sessionId));
    if (remaining) {
      await switchSession(remaining.sessionId);
    } else {
      await createNewTaskSession();
    }
  }

  showToast("已归档会话", "ok", {
    label: "撤销",
    onClick: () => unarchiveSessionById(sessionId)
  });
}

function unarchiveSessionById(sessionId) {
  const set = getArchivedSessionSet();
  if (!set.delete(sessionId)) return;
  saveArchivedSessionSet(set);
  renderSessionDrawer();
  if (!$("settings-modal")?.classList.contains("hidden") && settingsActiveTab === "archived") {
    renderSettingsPanel("archived");
  }
  showToast("已取消归档");
}

async function deleteSessionById(sessionId) {
  try {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    const set = getArchivedSessionSet();
    if (set.delete(sessionId)) {
      saveArchivedSessionSet(set);
    }
    showToast("已彻底删除会话");
    await refreshSessions();
    await reloadCurrentMessages();
    if (!$("settings-modal")?.classList.contains("hidden") && settingsActiveTab === "archived") {
      renderSettingsPanel("archived");
    }
  } catch (err) {
    showToast(err?.message || "删除会话失败", "error");
  }
}

async function createNewTaskSession() {
  pluginsViewOpen = false;
  const reqSeq = ++sessionSwitchSeq;
  switchingSession = true;
  try {
    saveCurrentSessionSnapshot();
    const res = await post("/api/sessions", {});
    if (reqSeq !== sessionSwitchSeq) return;
    saveCurrentSessionSnapshot();
    selectSession(res.sessionId);
    loadHistoryIntoEntries([]);
    restoreSessionDraft(res.sessionId);
    setRunning(false);
    await refreshSessions();
    if (reqSeq !== sessionSwitchSeq) return;
    await refreshState();
    syncViewMode();
    if (window.innerWidth < 900) toggleDrawer(false);
    $("chat-input")?.focus();
  } catch (err) {
    showToast(`新建任务失败: ${err?.message || err}`, "error");
  } finally {
    if (reqSeq === sessionSwitchSeq) {
      switchingSession = false;
    }
  }
}

function openSessionContextMenu(anchorOrPoint, session) {
  openContextMenu(anchorOrPoint, [
    {
      label: "分叉会话",
      iconPaths: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M18 9a9 9 0 0 1-9 9"],
      onClick: async () => {
        try {
          if (!session.active) await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/switch`);
          await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/fork`, {});
          showToast("已分叉新会话");
          await refreshSessions();
          await reloadCurrentMessages();
        } catch (err) {
          showToast(`分叉失败: ${err?.message || err}`, "error");
        }
      }
    },
    {
      label: "导出 Markdown",
      iconPaths: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
      onClick: () => downloadExport(session.sessionId, "md")
    },
    {
      label: "导出 JSON",
      iconPaths: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"],
      onClick: () => downloadExport(session.sessionId, "transcript")
    },
    { divider: true },
    {
      label: "归档会话",
      iconPaths: ["M21 8v13H3V8", "M1 3h22v5H1Z", "M10 12h4"],
      onClick: () => archiveSessionById(session.sessionId)
    }
  ]);
}

function openProjectContextMenu(anchorEl) {
  openContextMenu(anchorEl, [
    {
      label: "在此工作区新建任务",
      iconPaths: ["M12 5v14", "M5 12h14"],
      onClick: () => createNewTaskSession()
    },
    {
      label: "查看全部会话",
      iconPaths: ["M8 6h13", "M8 12h13", "M8 18h13", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
      onClick: () => openSessionsModal()
    },
    ...(state.sessionId
      ? [
          { divider: true },
          {
            label: "导出当前会话 (Markdown)",
            iconPaths: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"],
            onClick: () => downloadExport(state.sessionId, "md")
          },
          {
            label: "导出当前会话 (JSON)",
            iconPaths: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"],
            onClick: () => downloadExport(state.sessionId, "transcript")
          }
        ]
      : [])
  ]);
}

function renderSessionDrawer() {
  const list = $("session-list");
  if (!list) return;
  const kw = ($("session-filter")?.value ?? "").trim().toLowerCase();
  list.replaceChildren();
  // 过滤已归档会话，并按更新时间稳定排序（不因选中某个会话而强行置顶跳行）
  const archivedSet = getArchivedSessionSet();
  const visibleSessions = state.sessions.filter((s) => !archivedSet.has(s.sessionId));
  const stableSorted = sortSessionsByTime(visibleSessions);
  const filtered = kw
    ? stableSorted.filter((s) => s.sessionId.toLowerCase().includes(kw) || (s.preview ?? "").toLowerCase().includes(kw))
    : stableSorted;
  if (filtered.length === 0) {
    const emptyText = kw
      ? "无匹配任务"
      : !state.sessionsLoaded
        ? "正在加载历史会话…"
        : "暂无历史任务";
    list.append(el("li", "session-empty", emptyText));
    return;
  }
  for (const s of filtered) {
    const isCurrent = Boolean(s.active || s.sessionId === state.sessionId);
    const isSessionRunning = Boolean(
      state.runningSessionIds?.has(s.sessionId) || (isCurrent && state.isRunning)
    );
    const isSessionPending = Boolean(
      state.pendingApprovalSessionIds?.has(s.sessionId) ||
        state.pendingQuestionSessionIds?.has(s.sessionId)
    );
    const li = el(
      "li",
      `session-item${isCurrent && !pluginsViewOpen ? " active" : ""}${isCurrent && pluginsViewOpen ? " is-current" : ""}`
    );
    const title = (s.preview && s.preview.trim()) ? s.preview.trim() : `会话 ${s.sessionId.slice(0, 8)}`;
    const relTime = formatRelativeTime(s.updatedAt);
    const exactTime = formatExactTimestamp(s.updatedAt);
    li.title = exactTime ? `${title}\n更新于 ${exactTime}` : title;
    li.append(el("div", "session-item-title", title));
    if (isSessionPending) {
      li.append(el("span", "session-pending-badge", "待确认"));
    } else if (isSessionRunning) {
      li.append(el("span", "session-running-badge", "执行中"));
    } else if (relTime) {
      li.append(el("span", "session-item-time", relTime));
    }
    li.addEventListener("click", () => {
      closeContextMenu();
      if (window.innerWidth < 900) toggleDrawer(false);
      if (s.sessionId === state.sessionId) {
        closePluginsPage();
        return;
      }
      pluginsViewOpen = false;
      void switchSession(s.sessionId);
    });
    li.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openSessionContextMenu({ x: ev.clientX, y: ev.clientY }, s);
    });
    const acts = el("div", "session-actions");
    const moreBtn = el("button", "session-icon-btn more-dots-btn");
    moreBtn.type = "button";
    moreBtn.title = "更多操作";
    moreBtn.setAttribute("aria-label", "会话更多操作");
    const ns = "http://www.w3.org/2000/svg";
    const dotsSvg = document.createElementNS(ns, "svg");
    dotsSvg.setAttribute("viewBox", "0 0 24 24");
    dotsSvg.setAttribute("width", "15");
    dotsSvg.setAttribute("height", "15");
    dotsSvg.setAttribute("fill", "currentColor");
    dotsSvg.setAttribute("aria-hidden", "true");
    for (const cy of [5.5, 12, 18.5]) {
      const c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", "12");
      c.setAttribute("cy", String(cy));
      c.setAttribute("r", "1.65");
      dotsSvg.append(c);
    }
    moreBtn.append(dotsSvg);
    moreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openSessionContextMenu(moreBtn, s);
    });
    acts.append(moreBtn);
    li.append(acts);
    list.append(li);
  }
}

async function refreshModels() {
  try {
    const [data, providerData] = await Promise.all([
      api("/api/models"),
      api("/api/models/providers")
    ]);
    state.models = data.presets ?? [];
    state.currentModel = data.current;
    state.modelProviders = providerData.providers ?? [];
    state.activeProvider = providerData.active ?? null;
    if (providerData.configFiles) {
      state.configFiles = providerData.configFiles;
    }
    renderHeaderAndMeta();
    updateOnboardingBanner();
  } catch {
    /* 未装配时静默 */
  }
}

async function refreshPlugins() {
  try {
    const data = await api("/api/plugins");
    state.plugins = data.plugins ?? [];
    state.pluginTools = data.toolGroups ?? [];
    state.pluginCatalog = data.pluginCatalog ?? null;
  } catch {
    /* 静默 */
  }
}

async function refreshCommands() {
  try {
    const data = await api("/api/commands");
    state.serverCommands = data.commands ?? [];
  } catch {
    /* 静默 */
  }
}

async function switchSession(sessionId) {
  if (sessionId === state.sessionId) {
    closePluginsPage();
    return;
  }
  const reqSeq = ++sessionSwitchSeq;
  switchingSession = true;
  try {
    saveCurrentSessionSnapshot();
    const res = await post(`/api/sessions/${encodeURIComponent(sessionId)}/switch`);
    if (reqSeq !== sessionSwitchSeq) return;
    saveCurrentSessionSnapshot();
    pluginsViewOpen = false;
    selectSession(res.sessionId);
    setStatusMsg("");
    const targetRunning = state.runningSessionIds?.has(res.sessionId) ?? false;
    if (targetRunning && restoreSessionSnapshot(res.sessionId)) {
      setRunning(true);
      renderTranscript();
      renderSidebar();
      syncViewMode();
    } else {
      loadHistoryIntoEntries(res.messages ?? []);
      setRunning(targetRunning);
    }
    restoreSessionDraft(res.sessionId);
    await refreshSessions();
    if (reqSeq !== sessionSwitchSeq) return;
    await refreshState();
  } catch (err) {
    showToast(`会话切换失败: ${err.message}`, "error");
  } finally {
    if (reqSeq === sessionSwitchSeq) {
      switchingSession = false;
    }
  }
}

async function reloadCurrentMessages() {
  if (!state.sessionId) {
    loadHistoryIntoEntries([]);
    return;
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/messages`);
    loadHistoryIntoEntries(data.messages ?? []);
  } catch {
    loadHistoryIntoEntries([]);
  }
}

async function setRuntimeMode(next) {
  try {
    const res = await post("/api/mode", { mode: next });
    state.mode = res?.mode ?? next;
    renderHeaderAndMeta();
  } catch (err) {
    showToast(`模式切换失败: ${err.message}`, "error");
  }
}

async function setPermissionMode(mode) {
  try {
    const res = await post("/api/permission", { permissionMode: mode });
    state.permissionMode = res?.permissionMode ?? mode;
    renderHeaderAndMeta();
    renderPermPopup();
  } catch (err) {
    showToast(`权限切换失败: ${err.message}`, "error");
  }
}

const SSE_EVENTS = [
  "agent:turn:start", "agent:step:start", "agent:reasoning:delta", "agent:text:delta", "agent:step:end",
  "agent:tool:start", "agent:tool:end", "agent:artifact:created", "agent:question:answered", "agent:turn:steered", "agent:turn:end",
  "web:turn:error", "context:compacted",
  "approval:pending", "approval:resolved",
  "question:pending", "question:resolved",
  "task:plan:updated", "task:files:updated", "policy:decision",
  "runtime:mode:changed", "runtime:permission:changed", "model:switched",
  "session:switched", "session:forked", "session:deleted", "session:cleared",
  "session:active-deleted", "models:updated", "plugins:changed",
  "subagent:spawned", "subagent:progress", "subagent:completed",
  "subagent:failed", "subagent:cancelled",
  "updater:available", "updater:progress", "updater:updated"
];

function getOrCreateBgSnapshot(sid) {
  let snap = state.sessionCache.get(sid);
  if (!snap) {
    snap = {
      entries: [],
      sessionTitle: "",
      turnStartMs: Date.now(),
      turnStepTokens: 0,
      sessionTotalTokens: 0,
      sessionElapsedMs: 0,
      lastTokens: 0,
      optimisticTurnPending: false,
      taskPlan: { steps: [], updatedAt: "" },
      fileDiffs: [],
      collapsedToolGroups: new Set(),
      expandedToolGroups: new Set()
    };
    state.sessionCache.set(sid, snap);
  }
  return snap;
}

function handleBackgroundSseEvent(name, data, evSid) {
  const snap = getOrCreateBgSnapshot(evSid);
  switch (name) {
    case "agent:turn:start":
      state.runningSessionIds.add(evSid);
      snap.turnStartMs = Date.now();
      snap.turnStepTokens = 0;
      if (!snap.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        snap.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      if (snap.optimisticTurnPending) {
        snap.optimisticTurnPending = false;
        const lastUser = [...snap.entries].reverse().find((e) => e.kind === "user" && e.optimistic);
        if (lastUser) {
          lastUser.text = data.userInput ?? lastUser.text;
          lastUser.turnStartMs = snap.turnStartMs;
          delete lastUser.optimistic;
        } else {
          snap.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: snap.turnStartMs });
        }
        if (!snap.entries.some((e) => e.kind === "thinking")) {
          snap.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
        }
      } else {
        snap.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: snap.turnStartMs });
        snap.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      }
      renderSessionDrawer();
      syncDesktopRunningState();
      void refreshSessions();
      break;
    case "agent:text:delta": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...snap.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      const last = snap.entries[snap.entries.length - 1];
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
      } else {
        snap.entries.push({ kind: "assistant", step: data.step, text: data.delta ?? "" });
      }
      break;
    }
    case "agent:reasoning:delta": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const now = Date.now();
      const last = snap.entries[snap.entries.length - 1];
      if (last && last.kind === "reasoning" && last.step === data.step) {
        last.text += data.delta ?? "";
        last.endedAt = now;
      } else {
        snap.entries.push({ kind: "reasoning", step: data.step, text: data.delta ?? "", startedAt: now, endedAt: now });
      }
      break;
    }
    case "agent:step:end":
      if (data.usage?.totalTokens) {
        snap.turnStepTokens = (snap.turnStepTokens || 0) + data.usage.totalTokens;
      }
      break;
    case "agent:tool:start": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...snap.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      snap.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      break;
    }
    case "agent:tool:end": {
      const target = [...snap.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        target.subagentReceipt = parseJsonObject(target.fullOutput)?.subagentReceipt;
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      break;
    }
    case "agent:artifact:created":
      if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
        snap.entries.push({
          kind: "artifact",
          callId: data.callId,
          toolName: data.toolName,
          artifacts: data.artifacts
        });
      }
      break;
    case "agent:question:answered":
      if (data.content) {
        snap.entries.push({ kind: "note", level: "", text: data.content });
      }
      break;
    case "agent:turn:steered":
      if (data.content) {
        snap.entries.push({ kind: "user", text: data.content });
      }
      break;
    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        snap.entries.push({ kind: "note", level: "warn", text: `⚠ 策略拦截 [${data.toolName}]: ${data.reason}` });
      }
      break;
    case "agent:turn:end":
    case "web:turn:error": {
      state.runningSessionIds.delete(evSid);
      const savedDraft = snap.draftText ?? "";
      if (savedDraft) {
        state.sessionCache.set(evSid, { draftText: savedDraft });
      } else {
        state.sessionCache.delete(evSid);
      }
      renderSessionDrawer();
      syncDesktopRunningState();
      void refreshSessions();
      break;
    }
    case "task:plan:updated":
      snap.taskPlan = data;
      break;
    case "task:files:updated":
      snap.fileDiffs = Array.isArray(data) ? data : (data.files ?? []);
      break;
    default:
      break;
  }
}

function handleSseEvent(name, data) {
  const evSid = data && typeof data === "object" && !Array.isArray(data) && typeof data.sessionId === "string"
    ? data.sessionId
    : undefined;
  if (name === "approval:pending") {
    if (!state.allPendingApprovals.some((a) => a.approvalId === data.approvalId)) {
      state.allPendingApprovals = [...(state.allPendingApprovals ?? []), data];
    }
    if (evSid) state.pendingApprovalSessionIds.add(evSid);
    if (!evSid || evSid === state.sessionId) {
      if (!state.pendingApprovals.some((a) => a.approvalId === data.approvalId)) {
        state.pendingApprovals.push(data);
        state.dockSelectedIdx = 0;
        syncViewMode();
      }
    }
    renderSessionDrawer();
    return;
  }
  if (name === "approval:resolved") {
    state.allPendingApprovals = (state.allPendingApprovals ?? []).filter((a) => a.approvalId !== data.approvalId);
    if (evSid && !state.allPendingApprovals.some((a) => a.sessionId === evSid)) {
      state.pendingApprovalSessionIds.delete(evSid);
    }
    if (!evSid || evSid === state.sessionId) {
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== data.approvalId);
      state.dockSelectedIdx = 0;
      if (data.reason !== "session_memory") {
        state.entries.push({ kind: "note", level: "", text: `ℹ 审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）` });
      }
      renderTranscript();
    }
    renderSessionDrawer();
    return;
  }
  if (name === "question:pending") {
    if (!state.allPendingQuestions.some((q) => q.questionId === data.questionId)) {
      state.allPendingQuestions = [...(state.allPendingQuestions ?? []), data];
    }
    if (evSid) state.pendingQuestionSessionIds.add(evSid);
    if (!evSid || evSid === state.sessionId) {
      if (!state.pendingQuestions.some((q) => q.questionId === data.questionId)) {
        state.pendingQuestions.push(data);
        if (!state.questionDraft || state.questionDraft.questionId !== data.questionId) {
          initQuestionDraft(data);
        }
        syncViewMode();
      }
    }
    renderSessionDrawer();
    return;
  }
  if (name === "question:resolved") {
    state.allPendingQuestions = (state.allPendingQuestions ?? []).filter((q) => q.questionId !== data.questionId);
    if (evSid && !state.allPendingQuestions.some((q) => q.sessionId === evSid)) {
      state.pendingQuestionSessionIds.delete(evSid);
    }
    if (!evSid || evSid === state.sessionId) {
      state.pendingQuestions = state.pendingQuestions.filter((q) => q.questionId !== data.questionId);
      if (state.questionDraft?.questionId === data.questionId) state.questionDraft = null;
      syncPendingDockForCurrentSession();
      syncViewMode();
    }
    renderSessionDrawer();
    return;
  }
  if (
    evSid &&
    evSid !== state.sessionId &&
    (name.startsWith("agent:") || name === "web:turn:error" || name === "task:plan:updated" || name === "task:files:updated" || name === "policy:decision")
  ) {
    handleBackgroundSseEvent(name, data, evSid);
    return;
  }

  switch (name) {
    case "agent:turn:start":
      state.turnStartMs = Date.now();
      state.turnStepTokens = 0;
      setRunning(true);
      setStatusMsg("");
      setWelcomeNotice("");
      if (!state.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      if (state.optimisticTurnPending) {
        state.optimisticTurnPending = false;
        const lastUser = [...state.entries].reverse().find((e) => e.kind === "user" && e.optimistic);
        if (lastUser) {
          lastUser.text = data.userInput ?? lastUser.text;
          lastUser.turnStartMs = state.turnStartMs;
          delete lastUser.optimistic;
        } else {
          state.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: state.turnStartMs });
        }
        if (!state.entries.some((e) => e.kind === "thinking")) {
          state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
        }
      } else {
        state.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: state.turnStartMs });
        state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      }
      state.userScrolledUp = false;
      renderTranscript();
      renderSidebar();
      void refreshSessions();
      break;

    case "agent:text:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...state.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      const last = state.entries[state.entries.length - 1];
      let fullText;
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
        fullText = last.text;
      } else {
        fullText = data.delta ?? "";
        state.entries.push({ kind: "assistant", step: data.step, text: fullText });
      }
      // 增量补丁保持工具分组按钮 DOM 稳定，流式期间鼠标仍可点击展开/收起
      if (!patchStreamingAssistantText(data.step, fullText)) {
        scheduleTranscriptRender();
      }
      break;
    }

    case "agent:reasoning:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const now = Date.now();
      const last = state.entries[state.entries.length - 1];
      let fullReasoning;
      if (last && last.kind === "reasoning" && last.step === data.step) {
        last.text += data.delta ?? "";
        last.endedAt = now;
        fullReasoning = last.text;
      } else {
        fullReasoning = data.delta ?? "";
        state.entries.push({ kind: "reasoning", step: data.step, text: fullReasoning, startedAt: now, endedAt: now });
      }
      if (!patchStreamingReasoningText(data.step, fullReasoning)) {
        scheduleTranscriptRender();
      }
      break;
    }

    case "agent:step:end": {
      if (data.usage?.totalTokens) {
        state.turnStepTokens = (state.turnStepTokens || 0) + data.usage.totalTokens;
        renderOverviewTelemetry();
      }
      break;
    }

    case "agent:tool:start": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...state.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      state.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      renderTranscript();
      break;
    }

    case "agent:tool:end": {
      const target = [...state.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        target.subagentReceipt = parseJsonObject(target.fullOutput)?.subagentReceipt;
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      renderTranscript();
      break;
    }

    case "agent:artifact:created":
      if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
        state.entries.push({
          kind: "artifact",
          callId: data.callId,
          toolName: data.toolName,
          artifacts: data.artifacts
        });
        renderTranscript();
      }
      break;

    case "agent:question:answered":
      if (data.content) {
        state.entries.push({ kind: "note", level: "", text: data.content });
        renderTranscript();
      }
      break;

    case "agent:turn:end": {
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      let turnTokens = data.usage?.totalTokens ?? state.turnStepTokens ?? 0;
      if (turnTokens === 0) {
        // 回合被提前取消且服务端未返回 usage 时，按本轮已输出字符数估算 token 消耗（避免显示 0）
        const lastUserIdx = state.entries.findLastIndex((e) => e.kind === "user");
        const turnEntries = lastUserIdx >= 0 ? state.entries.slice(lastUserIdx + 1) : state.entries;
        const streamedChars = turnEntries.reduce((acc, e) => {
          if (e.kind === "reasoning" || e.kind === "assistant") return acc + String(e.text || "").length;
          return acc;
        }, 0);
        if (streamedChars > 0) turnTokens = Math.max(1, Math.ceil(streamedChars / 2.5));
      }
      state.sessionTotalTokens = (state.sessionTotalTokens || 0) + turnTokens;
      state.lastTokens = state.sessionTotalTokens;
      state.turnStepTokens = 0;
      const elapsedMs = Math.max(0, Date.now() - (state.turnStartMs || Date.now()));
      state.turnStartMs = 0;
      state.lastTurnElapsedMs = elapsedMs;
      state.sessionElapsedMs = (state.sessionElapsedMs || 0) + elapsedMs;
      const elapsedSec = (elapsedMs / 1000).toFixed(2);
      state.entries.push({
        kind: "turn_summary",
        elapsedMs,
        elapsedSec,
        summary: {
          mode: state.mode,
          status: data.status,
          steps: data.steps ?? 0,
          toolCallsExecuted: data.toolCallsExecuted ?? 0,
          usage: data.usage,
          endReason: data.endReason
        }
      });
      if (data.status === "error" && data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 回合异常: ${data.error}` });
      }
      const endStatusLabel =
        data.status === "completed" ? "已完成"
          : data.status === "cancelled" ? "已取消"
            : data.status === "partial" ? "部分完成"
            : data.status === "blocked" ? "已阻断"
            : data.status === "error" ? "执行异常"
              : (data.status || "已完成");
      setStatusMsg(`回合结束: ${endStatusLabel}`);
      renderTranscript();
      renderSidebar();
      void refreshSessions();
      break;
    }

    case "web:turn:error":
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      setRunning(false);
      setStatusMsg("回合执行异常");
      if (data.error) {
        state.entries.push({ kind: "note", level: "error", text: `✗ 执行错误: ${data.error}` });
        renderTranscript();
      }
      break;

    case "agent:turn:steered":
      if (data.content) {
        state.entries.push({ kind: "user", text: data.content });
        renderTranscript();
      }
      break;

    case "context:compacted":
      showToast(`上下文已压缩 (${data.beforeTokens ?? ""}→${data.afterTokens ?? ""} tokens)`);
      void refreshState();
      break;

    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        state.entries.push({ kind: "note", level: "warn", text: `⚠ 策略拦截 [${data.toolName}]: ${data.reason}` });
        renderTranscript();
      }
      break;

    case "approval:pending":
      state.pendingApprovals.push(data);
      state.dockSelectedIdx = 0;
      syncViewMode();
      break;

    case "approval:resolved":
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== data.approvalId);
      state.dockSelectedIdx = 0;
      if (data.reason !== "session_memory") {
        state.entries.push({ kind: "note", level: "", text: `ℹ 审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）` });
      }
      renderTranscript();
      break;

    case "question:pending":
      state.pendingQuestions.push(data);
      initQuestionDraft(data);
      syncViewMode();
      break;

    case "question:resolved":
      state.pendingQuestions = state.pendingQuestions.filter((q) => q.questionId !== data.questionId);
      if (state.questionDraft?.questionId === data.questionId) state.questionDraft = null;
      syncViewMode();
      break;

    case "task:plan:updated":
      state.taskPlan = data;
      renderSidebar();
      break;

    case "task:files:updated":
      state.fileDiffs = Array.isArray(data) ? data : (data?.files ?? []);
      if (state.fileDiffs.length > 0) state.selectedFileIndex = 0;
      renderSidebar();
      break;

    case "runtime:mode:changed":
      state.mode = data.mode;
      renderHeaderAndMeta();
      break;

    case "runtime:permission:changed":
      state.permissionMode = data.permissionMode;
      renderHeaderAndMeta();
      break;

    case "model:switched":
      void refreshModels();
      break;

    case "session:switched":
    case "session:forked":
      void refreshSessions();
      if (!switchingSession) {
        void refreshState();
      }
      break;

    case "session:deleted":
    case "session:active-deleted": {
      const removedId = name === "session:active-deleted" ? data?.oldSessionId : data?.sessionId;
      if (removedId) {
        state.sessionCache.delete(removedId);
        state.runningSessionIds.delete(removedId);
        state.pendingApprovalSessionIds.delete(removedId);
        state.pendingQuestionSessionIds.delete(removedId);
        state.allPendingApprovals = (state.allPendingApprovals ?? []).filter((a) => a.sessionId !== removedId);
        state.allPendingQuestions = (state.allPendingQuestions ?? []).filter((q) => q.sessionId !== removedId);
      }
      void refreshSessions();
      if (!switchingSession) {
        void refreshState();
      }
      break;
    }

    case "session:cleared":
      void refreshSessions();
      void refreshState();
      break;

    case "models:updated":
      void refreshModels().then(() => {
        if (modelPopupMode) renderModelPopup();
        if (!$("settings-modal")?.classList.contains("hidden") && settingsActiveTab === "models") {
          renderSettingsPanel("models");
        }
        showToast("检测到配置文件更新，已自动刷新模型");
      });
      void refreshState();
      break;

    case "plugins:changed":
      void refreshPlugins();
      void refreshState();
      break;

    case "subagent:spawned": {
      if (data.ownerSessionId != null && data.ownerSessionId !== state.sessionId) break;
      const idx = state.subagents.findIndex((r) => r.runId === data.runId);
      const entry = {
        runId: data.runId,
        ownerSessionId: data.ownerSessionId,
        startedAt: data.startedAt,
        role: data.role || "subagent",
        backend: data.backend || "builtin",
        mode: data.mode || "isolated",
        depth: data.depth ?? 1,
        task: "",
        status: "running",
        steps: 0,
        toolCallsExecuted: 0
      };
      if (idx >= 0) Object.assign(state.subagents[idx], entry);
      else state.subagents.push(entry);
      renderSidebar();
      void refreshSubagentsQuiet();
      break;
    }

    case "subagent:progress": {
      if (data.ownerSessionId != null && data.ownerSessionId !== state.sessionId) break;
      if (data.budget) state.subagentBudget = data.budget;
      const target = state.subagents.find((r) => r.runId === data.runId);
      if (target) {
        if (data.progressTokens != null) target.progressTokens = data.progressTokens;
        target.tokensPartial = data.tokensPartial;
        if (typeof data.message === "string") target.lastProgress = data.message;
        if (typeof data.steps === "number") target.steps = data.steps;
        if (typeof data.toolCallsExecuted === "number") target.toolCallsExecuted = data.toolCallsExecuted;
        renderSidebar();
      } else if (data.budget) {
        renderSidebar();
      }
      if (state.modal?.kind === "agents" || state.modal?.kind === "agent-detail") {
        void refreshSubagentsQuiet();
      }
      break;
    }

    case "subagent:completed":
    case "subagent:failed":
    case "subagent:cancelled":
      void refreshSubagentsQuiet();
      break;

    case "updater:available":
    case "updater:progress":
    case "updater:updated":
      handleUpdaterSseEvent(name, data);
      break;

    default:
      break;
  }
}

async function connectSse() {
  clearTimeout(state.reconnectTimer);
  try {
    const { ticket } = await post("/api/auth/sse-ticket");
    state.eventSource?.close();
    const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
    state.eventSource = source;
    source.onopen = () => {
      const wasDisconnected = !state.sseConnected;
      state.sseConnected = true;
      setConnection(true);
      if (wasDisconnected) {
        if (state.updaterStatus?.job?.restarting) {
          window.location.reload();
          return;
        }
        void refreshState().catch(() => {});
        void refreshSessions().catch(() => {});
        void refreshUpdaterStatusQuiet();
      }
    };
    source.onerror = () => {
      state.sseConnected = false;
      setConnection(false);
      source.close();
      state.reconnectTimer = setTimeout(connectSse, 2000);
    };
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (ev) => {
        try {
          handleSseEvent(name, JSON.parse(ev.data));
        } catch {
          /* 忽略非法帧 */
        }
      });
    }
  } catch (err) {
    state.sseConnected = false;
    setConnection(false);
    if (err.status === 401) {
      clearToken();
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
      return;
    }
    state.reconnectTimer = setTimeout(connectSse, 2000);
  }
}

// ── 输入发送与全局热键 ───────────────────────────────────────────
function autoResizeInput() {
  const input = $("chat-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(160, Math.max(24, input.scrollHeight))}px`;
}

const pendingAttachments = [];
const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function renderAttachmentBar() {
  const bar = $("attachment-bar");
  if (!bar) return;
  bar.textContent = "";
  if (pendingAttachments.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  pendingAttachments.forEach((att, idx) => {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const label = att.type === "image" ? `🖼 ${att.alt || att.source.mediaType}` : `📄 ${att.filename}`;
    chip.append(document.createTextNode(label));
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attachment-rm";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      pendingAttachments.splice(idx, 1);
      renderAttachmentBar();
    });
    chip.append(rm);
    bar.append(chip);
  });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function handleSelectedFiles(fileList) {
  for (const file of Array.from(fileList || [])) {
    if (pendingAttachments.length >= 8) {
      showToast("单条消息最多附加 8 个文件", "error");
      break;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast(`文件 '${file.name}' 超过 5MB 上限`, "error");
      continue;
    }
    const mime = file.type || "application/octet-stream";
    if (IMAGE_MIMES.has(mime)) {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "image",
        source: { type: "base64", mediaType: mime, data },
        alt: file.name
      });
    } else if (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "image/svg+xml" ||
      /\.(md|txt|json|yaml|yml|ts|js|mjs|py|c|h|cpp|eprj3|kicad_sch|kicad_pcb|csv|xml|svg)$/i.test(file.name)
    ) {
      const text = await file.text();
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "text", text },
        sizeBytes: file.size
      });
    } else {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "base64", data },
        sizeBytes: file.size
      });
    }
  }
  renderAttachmentBar();
}

async function sendCurrentInput() {
  if (state.isRunning) {
    try {
      const res = await post("/api/chat/cancel", {
        ...(state.sessionId ? { sessionId: state.sessionId } : {})
      });
      if (!res || res.cancelled === false) {
        state.optimisticTurnPending = false;
        state.entries = state.entries.filter((e) => e.kind !== "thinking");
        setRunning(false);
        setStatusMsg("当前无进行中回合，已同步最新状态");
        renderTranscript();
        await refreshState();
        await reloadCurrentMessages();
      } else {
        setStatusMsg("正在取消当前回合...");
        // 若 SSE 意外断连导致未收到 turn:end，兜底同步运行态
        setTimeout(() => {
          if (state.isRunning) {
            void refreshState().then(() => {
              if (!state.isRunning) {
                state.entries = state.entries.filter((e) => e.kind !== "thinking");
                setStatusMsg("");
                renderTranscript();
                void reloadCurrentMessages();
              }
            }).catch(() => {});
          }
        }, 2500);
      }
    } catch (err) {
      showToast(`取消失败: ${err.message}`, "error");
    }
    return;
  }
  const chatInputEl = $("chat-input");
  const input = chatInputEl.value.trim();
  const attachments = pendingAttachments.splice(0, pendingAttachments.length);
  renderAttachmentBar();
  if (!input && attachments.length === 0) {
    if (chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
    return;
  }

  if (input) {
    state.inputHistory.push(input);
    state.inputHistoryIdx = -1;
  }
  chatInputEl.value = "";
  autoResizeInput();
  closeSlashPopup();
  queueMicrotask(() => {
    if (chatInputEl.value.trim() === "" && chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
  });

  if (input.startsWith("/") && attachments.length === 0) {
    await runSlashCommand(input);
    return;
  }

  const displayText =
    input ||
    `[附件: ${attachments.map((a) => (a.type === "image" ? a.alt || "image" : a.filename)).join(", ")}]`;

  try {
    // 立即切入对话视图并展示用户消息，避免等待 SSE 首帧或短时断连造成页面停留在欢迎页
    state.optimisticTurnPending = true;
    state.turnStartMs = Date.now();
    if (!state.sessionTitle && displayText) {
      const line = displayText.replace(/\s+/g, " ").trim();
      state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
    }
    state.entries.push({ kind: "user", text: displayText, optimistic: true, turnStartMs: state.turnStartMs });
    state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
    state.userScrolledUp = false;
    setRunning(true);
    setStatusMsg("");
    setWelcomeNotice("");
    renderTranscript();
    renderSidebar();

    if (!state.sseConnected) {
      void connectSse();
    }

    await post("/api/chat/turn", {
      input,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(attachments.length > 0 ? { attachments } : {})
    });
  } catch (err) {
    state.optimisticTurnPending = false;
    state.entries = state.entries.filter((e) => !(e.kind === "user" && e.optimistic) && e.kind !== "thinking");
    setRunning(false);
    renderTranscript();
    showToast(`发送失败: ${err.message}`, "error");
    $("chat-input").value = input;
    pendingAttachments.push(...attachments);
    renderAttachmentBar();
    autoResizeInput();
  }
}

const THEME_STORAGE_KEY = "lincode-theme";

function resolveEffectiveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyThemePreference(pref) {
  const effective = resolveEffectiveTheme(pref);
  document.documentElement.dataset.theme = effective;
  $("theme-icon-sun")?.classList.toggle("hidden", effective !== "dark");
  $("theme-icon-moon")?.classList.toggle("hidden", effective !== "light");
  try {
    window.chrome?.webview?.postMessage({ type: "lincode:desktop-theme", theme: effective });
  } catch {
    /* 非桌面宿主忽略 */
  }
}

const FONT_SIZE_KEY = "lincode-font-size";
const REDUCE_MOTION_KEY = "lincode-reduce-motion";

function applyDisplayPreferences() {
  const fontPref = localStorage.getItem(FONT_SIZE_KEY) || "normal";
  document.documentElement.dataset.fontSize = fontPref;
  const reduceMotion = localStorage.getItem(REDUCE_MOTION_KEY) === "1";
  document.body.classList.toggle("reduce-motion", reduceMotion);
}

function updateOnboardingBanner() {
  const banner = $("onboarding-banner");
  if (!banner) return;
  // 仅当装配了 model-manager（有提供商列表）但尚无任何已配置模型时展示首次引导
  const hasProviders = (state.modelProviders ?? []).length > 0;
  const hasConfiguredModel = (state.models ?? []).some((m) => m.configured);
  const needsSetup = hasProviders && !hasConfiguredModel;
  banner.classList.toggle("hidden", !needsSetup);
}

function initTheme() {
  const saved = localStorage.getItem(THEME_STORAGE_KEY) || "system";
  applyThemePreference(saved);
  applyDisplayPreferences();
  window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener("change", () => {
    const current = localStorage.getItem(THEME_STORAGE_KEY) || "system";
    if (current === "system") applyThemePreference("system");
  });
}

function toggleThemeQuick() {
  const currentEffective = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  const next = currentEffective === "dark" ? "light" : "dark";
  localStorage.setItem(THEME_STORAGE_KEY, next);
  applyThemePreference(next);
}

function switchReviewTab(tabName) {
  document.querySelectorAll(".review-tab").forEach((btn) => {
    const active = btn.getAttribute("data-review-tab") === tabName;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  document.querySelectorAll(".review-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.id === `review-panel-${tabName}`);
  });
}

let modelPopupMode = null; // null | "models" | "thinking"
let settingsActiveTab = "general";
let expandedProviderId = null;

function openConfigFilePath(targetPath) {
  const filePath = targetPath || state.configFiles?.modelsPath || "~/.lincode/models.json";
  const desktopWebView = window.chrome?.webview;
  if (desktopWebView) {
    desktopWebView.postMessage({ type: "lincode:desktop-open-config", path: filePath });
    showToast(`正在打开配置文件：${filePath}`);
  } else {
    void copyText(filePath);
    showToast(`已复制配置文件路径：${filePath}`);
  }
}

function closeModelPopup() {
  modelPopupMode = null;
  const popup = $("model-popup");
  if (!popup) return;
  popup.classList.add("hidden");
  popup.replaceChildren();
}

async function selectModelAndThinking(entry, level) {
  closeModelPopup();
  try {
    if (!entry.active) {
      await post("/api/models/switch", { presetId: entry.id });
    }
    if (level !== undefined) {
      await post("/api/models/thinking", { level });
    }
    await refreshModels();
    await refreshState();
    const lvLabel = level !== undefined ? ` · ${formatThinkingLabel(level).text}` : "";
    showToast(`已切换为 ${formatModelDisplayName(entry.model)}${lvLabel}`);
  } catch (err) {
    showToast(`切换失败: ${err?.message || err}`, "error");
  }
}

function renderModelPopup() {
  const popup = $("model-popup");
  if (!popup) return;
  if (!modelPopupMode) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren();

  if (modelPopupMode === "thinking") {
    const supported = state.currentModel?.supportedThinkingLevels ?? [];
    if (supported.length === 0) {
      closeModelPopup();
      showToast("当前模型不支持调整思考强度");
      return;
    }
    const cur = state.currentModel?.thinkingLevel ?? null;
    const panel = el("div", "model-popup-main compact");
    panel.append(el("div", "model-popup-head", "强度"));
    for (const lv of [null, ...supported]) {
      const active = lv === cur;
      const row = el("button", `model-opt${active ? " active" : ""}`);
      row.type = "button";
      row.append(el("span", "model-opt-name", lv === null ? "默认" : formatThinkingLabel(lv).text));
      if (active) row.append(el("span", "model-opt-check", "✓"));
      row.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        closeModelPopup();
        try {
          await post("/api/models/thinking", { level: lv });
          await refreshModels();
          await refreshState();
          showToast(`已设置思考强度：${lv === null ? "默认" : formatThinkingLabel(lv).text}`);
        } catch (err) {
          showToast(`设置失败: ${err?.message || err}`, "error");
        }
      });
      panel.append(row);
    }
    popup.append(panel);
    return;
  }

  // 输入框仅展示已配置/就绪模型，右侧级联思考强度子菜单
  const configuredModels = (state.models ?? []).filter((m) => m.configured || m.active);
  const main = el("div", "model-popup-main");
  const submenu = el("div", "model-submenu hidden");

  const head = el("div", "model-popup-head");
  head.append(el("span", "", "模型"));
  const refreshBtn = el("button", "icon-btn small");
  refreshBtn.type = "button";
  refreshBtn.title = "刷新模型列表";
  refreshBtn.append(makeSvgPaths(["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"], 13));
  refreshBtn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    await refreshModels();
    renderModelPopup();
  });
  head.append(refreshBtn);
  main.append(head);

  const showThinkingSubmenu = (entry) => {
    const levels = Array.isArray(entry.thinkingLevels) ? entry.thinkingLevels : [];
    if (levels.length === 0) {
      submenu.classList.add("hidden");
      return;
    }
    submenu.replaceChildren();
    submenu.append(el("div", "model-popup-head", "强度"));
    const activeLv = entry.active ? (state.currentModel?.thinkingLevel ?? null) : null;
    for (const lv of [null, ...levels]) {
      const isCur = entry.active && lv === activeLv;
      const item = el("button", `model-opt${isCur ? " active" : ""}`);
      item.type = "button";
      item.append(el("span", "model-opt-name", lv === null ? "默认" : formatThinkingLabel(lv).text));
      if (isCur) item.append(el("span", "model-opt-check", "✓"));
      item.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void selectModelAndThinking(entry, lv);
      });
      submenu.append(item);
    }
    submenu.classList.remove("hidden");
  };

  if (configuredModels.length === 0) {
    main.append(
      el("div", "model-popup-empty", "暂无已配置的在线模型（当前可能处于离线 Mock 模式）")
    );
  } else {
    const list = el("div", "model-popup-list");
    // 按提供商分组展示
    const groups = new Map();
    for (const entry of configuredModels) {
      const groupKey = entry.providerLabel || entry.provider || "其他提供商";
      let bucket = groups.get(groupKey);
      if (!bucket) {
        bucket = [];
        groups.set(groupKey, bucket);
      }
      bucket.push(entry);
    }

    let groupIndex = 0;
    for (const [providerTitle, items] of groups) {
      const groupEl = el("div", `model-group${groupIndex > 0 ? " has-divider" : ""}`);
      groupEl.append(el("div", "model-group-head", providerTitle));
      for (const entry of items) {
        const hasLevels = Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.length > 0;
        const row = el("button", `model-opt${entry.active ? " active" : ""}`);
        row.type = "button";
        const left = el("div", "model-opt-left");
        left.append(el("span", "model-opt-name", formatModelDisplayName(entry.model)));
        if (entry.active && state.currentModel?.thinkingLevel) {
          left.append(el("span", "model-opt-sub", formatThinkingLabel(state.currentModel.thinkingLevel).text));
        }
        row.append(left);
        const right = el("div", "model-opt-right");
        if (entry.active) right.append(el("span", "model-opt-check", "✓"));
        if (hasLevels) right.append(el("span", "model-opt-chev", "›"));
        row.append(right);

        row.addEventListener("mouseenter", () => {
          if (hasLevels) showThinkingSubmenu(entry);
          else submenu.classList.add("hidden");
        });
        row.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void selectModelAndThinking(entry, undefined);
        });
        groupEl.append(row);
      }
      list.append(groupEl);
      groupIndex += 1;
    }
    main.append(list);
  }

  const foot = el("button", "model-popup-footer");
  foot.type = "button";
  foot.textContent = "在「设置 → 模型与提供商」中配置模型 →";
  foot.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeModelPopup();
    openSettingsModal("models");
  });
  main.append(foot);

  popup.append(main, submenu);
}

async function toggleModelPopup(mode) {
  if (modelPopupMode === mode) {
    closeModelPopup();
    return;
  }
  togglePermPopup(false);
  closeSlashPopup();
  closeContextMenu();
  await refreshModels();
  modelPopupMode = mode;
  renderModelPopup();
}

function closeSettingsModal() {
  $("settings-modal")?.classList.add("hidden");
}

function syncPluginSettingsNav() {
  const nav = document.querySelector(".settings-nav");
  if (!nav) return;
  nav.querySelectorAll('[data-plugin-settings="1"]').forEach((node) => node.remove());
  const sections = Array.isArray(state.settingsSections) ? state.settingsSections : [];
  if (sections.length === 0) return;
  const anchor = nav.querySelector('[data-settings-tab="models"]');
  let insertAfter = anchor;
  for (const sec of sections) {
    const btn = el("button", "settings-nav-item", sec.navLabel || sec.title);
    btn.type = "button";
    btn.setAttribute("data-settings-tab", `plugin:${sec.id}`);
    btn.setAttribute("data-plugin-settings", "1");
    btn.addEventListener("click", () => void openSettingsModal(`plugin:${sec.id}`));
    if (insertAfter && insertAfter.parentNode === nav) {
      insertAfter.insertAdjacentElement("afterend", btn);
      insertAfter = btn;
    } else {
      nav.append(btn);
    }
  }
}

async function openSettingsModal(initialTab = "general") {
  closeContextMenu();
  closeModelPopup();
  togglePermPopup(false);
  syncPluginSettingsNav();
  if (initialTab !== settingsActiveTab) {
    archivedDeleteAllConfirming = false;
  }
  settingsActiveTab = initialTab;
  $("settings-modal")?.classList.remove("hidden");
  document.querySelectorAll(".settings-nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-settings-tab") === settingsActiveTab);
  });
  if (settingsActiveTab === "models") {
    await refreshModels();
  }
  renderSettingsPanel(settingsActiveTab);
}

function renderSettingsPanel(tab) {
  const titleEl = $("settings-panel-title");
  const subEl = $("settings-panel-subtitle");
  const body = $("settings-panel-body");
  if (!body || !titleEl || !subEl) return;
  body.replaceChildren();

  if (tab.startsWith("plugin:")) {
    const secId = tab.slice("plugin:".length);
    const section = (state.settingsSections ?? []).find((s) => s.id === secId);
    if (section) {
      void renderPluginSettingsPanel(section, titleEl, subEl, body);
      return;
    }
  }

  if (tab === "general") {
    titleEl.textContent = "通用与外观";
    subEl.textContent = "配置工作台主题、默认运行模式与权限策略。";
    const pref = localStorage.getItem(THEME_STORAGE_KEY) || "system";

    // 1. 主题外观卡片（双栏卡片）
    const themeSec = el("div", "settings-section");
    themeSec.append(el("div", "settings-sec-title", "主题外观"));
    const cards = el("div", "settings-choice-grid");
    const themeChoices = [
      { id: "system", title: "跟随系统", desc: "自动同步 Windows 深浅色模式" },
      { id: "dark", title: "深色工作台", desc: "低对比深色背景 (#18181B)" },
      { id: "light", title: "浅色工作台", desc: "纯净浅色背景 (#FFFFFF)" }
    ];
    for (const c of themeChoices) {
      const card = el("button", `settings-choice-card${pref === c.id ? " active" : ""}`);
      card.type = "button";
      card.append(el("div", "choice-card-title", c.title), el("div", "choice-card-desc", c.desc));
      card.addEventListener("click", () => {
        localStorage.setItem(THEME_STORAGE_KEY, c.id);
        applyThemePreference(c.id);
        renderSettingsPanel("general");
      });
      cards.append(card);
    }
    themeSec.append(cards);
    body.append(themeSec);

    // 2. 运行模式与权限档位
    const execSec = el("div", "settings-section");
    execSec.append(el("div", "settings-sec-title", "执行与权限"));
    const listBox = el("div", "settings-card-list");

    const modeRow = el("div", "settings-row");
    const modeInfo = el("div", "settings-row-info");
    modeInfo.append(el("div", "settings-row-title", "运行模式"), el("div", "settings-row-desc", "Build 允许读写文件与执行命令；Plan 仅做只读分析规划"));
    const modeSeg = el("div", "settings-seg");
    for (const m of [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }]) {
      const b = el("button", `settings-seg-btn${state.mode === m.id ? " active" : ""}`, m.label);
      b.type = "button";
      b.addEventListener("click", async () => {
        await setRuntimeMode(m.id);
        renderSettingsPanel("general");
      });
      modeSeg.append(b);
    }
    modeRow.append(modeInfo, modeSeg);

    const permRow = el("div", "settings-row");
    const permInfo = el("div", "settings-row-info");
    permInfo.append(el("div", "settings-row-title", "权限档位"), el("div", "settings-row-desc", "控制工具执行与文件写入时的自动审批边界"));
    const permSel = document.createElement("select");
    permSel.className = "settings-select";
    for (const opt of PERMISSION_OPTIONS) {
      const o = document.createElement("option");
      o.value = opt.mode;
      o.textContent = opt.label;
      permSel.append(o);
    }
    permSel.value = state.permissionMode;
    permSel.addEventListener("change", async () => {
      await setPermissionMode(permSel.value);
      renderSettingsPanel("general");
    });
    permRow.append(permInfo, permSel);

    listBox.append(modeRow, permRow);
    execSec.append(listBox);
    body.append(execSec);

    // 3. 阅读与动效偏好
    const displaySec = el("div", "settings-section");
    displaySec.append(el("div", "settings-sec-title", "阅读与可访问性"));
    const displayBox = el("div", "settings-card-list");

    const fontRow = el("div", "settings-row");
    const fontInfo = el("div", "settings-row-info");
    fontInfo.append(el("div", "settings-row-title", "正文字号"), el("div", "settings-row-desc", "调整对话与文档正文的默认阅读字号"));
    const fontSeg = el("div", "settings-seg");
    const curFont = localStorage.getItem(FONT_SIZE_KEY) || "normal";
    for (const f of [{ id: "compact", label: "紧凑" }, { id: "normal", label: "标准" }, { id: "comfortable", label: "舒适" }]) {
      const b = el("button", `settings-seg-btn${curFont === f.id ? " active" : ""}`, f.label);
      b.type = "button";
      b.addEventListener("click", () => {
        localStorage.setItem(FONT_SIZE_KEY, f.id);
        applyDisplayPreferences();
        renderSettingsPanel("general");
      });
      fontSeg.append(b);
    }
    fontRow.append(fontInfo, fontSeg);

    const motionRow = el("div", "settings-row");
    const motionInfo = el("div", "settings-row-info");
    motionInfo.append(el("div", "settings-row-title", "减少动态效果"), el("div", "settings-row-desc", "关闭界面过渡动画与滑入动效"));
    const reduceOn = localStorage.getItem(REDUCE_MOTION_KEY) === "1";
    const motionSw = el("button", `plugin-switch${reduceOn ? " on" : ""}`);
    motionSw.type = "button";
    motionSw.setAttribute("role", "switch");
    motionSw.setAttribute("aria-checked", reduceOn ? "true" : "false");
    motionSw.append(el("span", "plugin-switch-thumb"));
    motionSw.addEventListener("click", () => {
      localStorage.setItem(REDUCE_MOTION_KEY, reduceOn ? "0" : "1");
      applyDisplayPreferences();
      renderSettingsPanel("general");
    });
    motionRow.append(motionInfo, motionSw);

    displayBox.append(fontRow, motionRow);
    displaySec.append(displayBox);
    body.append(displaySec);

    // 4. 工作区管理
    const wsSec = el("div", "settings-section");
    wsSec.append(el("div", "settings-sec-title", "工作区管理"));
    const wsBox = el("div", "settings-card-list");
    const curWsRow = el("div", "settings-row");
    const curWsInfo = el("div", "settings-row-info");
    curWsInfo.append(el("div", "settings-row-title", "当前授权工作区"), el("div", "settings-row-desc", state.cwd || "未设置"));
    const pickWsBtn = el("button", "ui-btn small", "切换目录");
    pickWsBtn.type = "button";
    pickWsBtn.addEventListener("click", () => {
      closeSettingsModal();
      requestSwitchWorkspace(null);
    });
    curWsRow.append(curWsInfo, pickWsBtn);
    wsBox.append(curWsRow);

    const savedWs = readSavedWorkspaces();
    const curNorm = (state.cwd || "").trim().replace(/[\\/]+$/, "").toLowerCase();
    for (const wsPath of savedWs) {
      if (wsPath.toLowerCase() === curNorm) continue;
      const r = el("div", "settings-row");
      const i = el("div", "settings-row-info");
      i.append(el("div", "settings-row-title", workspaceBasename(wsPath)), el("div", "settings-row-desc", wsPath));
      const a = el("div", "settings-row-actions");
      const swBtn = el("button", "ui-btn small", "切换");
      swBtn.type = "button";
      swBtn.addEventListener("click", () => { closeSettingsModal(); requestSwitchWorkspace(wsPath); });
      const rmBtn = el("button", "ui-btn small", "移除");
      rmBtn.type = "button";
      rmBtn.addEventListener("click", () => {
        const next = readSavedWorkspaces().filter((x) => x.toLowerCase() !== wsPath.toLowerCase());
        localStorage.setItem(SAVED_WORKSPACES_KEY, JSON.stringify(next));
        renderSavedWorkspacesList();
        renderSettingsPanel("general");
      });
      a.append(swBtn, rmBtn);
      r.append(i, a);
      wsBox.append(r);
    }
    wsSec.append(wsBox);
    body.append(wsSec);
    return;
  }

  if (tab === "models") {
    titleEl.textContent = "模型";
    subEl.textContent = "填入各提供商的 API 密钥即可使用其模型，修改配置文件后将自动同步刷新。";

    const providers = state.modelProviders ?? [];
    const listWrap = el("div", "provider-accordion-list");
    if (providers.length === 0) {
      listWrap.append(
        el("div", "settings-empty", "当前未装配统一模型管理器（如处于离线 Mock 模式）。请以默认模式启动 LinCode 后配置在线模型。")
      );
    } else {
      for (const p of providers) {
        const isExpanded = expandedProviderId === p.id;
        const card = el("div", `provider-card${isExpanded ? " expanded" : ""}`);

        // 顶部折叠行：名称 + 内置/自定义标签 + 绿点状态 + 编辑/删除按钮
        const headRow = el("div", "provider-card-head");
        const headLeft = el("div", "provider-head-left");
        headLeft.append(el("span", "provider-name", p.displayName));
        if (!p.builtin) {
          headLeft.append(el("span", "provider-tag", "自定义"));
        }
        if (p.hasApiKey) {
          const dot = el("span", "provider-status-dot ok");
          dot.title = p.apiKeySource === "stored" ? "API 密钥已保存" : "使用环境变量密钥";
          headLeft.append(dot);
        }
        const headRight = el("div", "provider-head-actions");
        const toggleBtn = el("button", "ui-btn small", isExpanded ? "收起" : "编辑");
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          expandedProviderId = isExpanded ? null : p.id;
          renderSettingsPanel("models");
        });
        headRight.append(toggleBtn);
        if (!p.builtin) {
          const delBtn = el("button", "ui-btn small danger", "删除");
          delBtn.type = "button";
          delBtn.addEventListener("click", async (ev) => {
            ev.stopPropagation();
            try {
              await api(`/api/models/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
              showToast(`已删除提供商 ${p.displayName}`);
              if (expandedProviderId === p.id) expandedProviderId = null;
              await refreshModels();
              renderSettingsPanel("models");
            } catch (err) {
              showToast(`删除失败: ${err?.message || err}`, "error");
            }
          });
          headRight.append(delBtn);
        }
        headRow.append(headLeft, headRight);
        headRow.addEventListener("click", () => {
          expandedProviderId = isExpanded ? null : p.id;
          renderSettingsPanel("models");
        });
        card.append(headRow);

        // 展开内联配置区（直接填 API Key + 获取可用模型 + 模型列表）
        if (isExpanded) {
          const detail = el("div", "provider-card-body");

          if (p.apiKeyEnv) {
            const keySec = el("div", "provider-field");
            keySec.append(el("div", "provider-field-label", `API 密钥（${p.apiKeyEnv}）`));
            const keyRow = el("div", "provider-key-row");
            const keyInput = document.createElement("input");
            keyInput.type = "password";
            keyInput.className = "ui-input";
            keyInput.autocomplete = "off";
            keyInput.placeholder = p.hasApiKey
              ? `当前已配置：${p.maskedApiKey || "••••••••"}（输入新密钥可覆盖）`
              : `粘贴 ${p.displayName} API Key 即可直接使用…`;
            const saveKeyBtn = el("button", "ui-btn primary small", "保存");
            saveKeyBtn.type = "button";
            saveKeyBtn.addEventListener("click", async () => {
              const val = keyInput.value.trim();
              if (!val) {
                showToast("请先输入 API 密钥", "error");
                return;
              }
              try {
                await post("/api/models/key", { envName: p.apiKeyEnv, apiKey: val });
                showToast(`已保存 ${p.displayName} API 密钥`);
                await refreshModels();
                await refreshState();
                renderSettingsPanel("models");
              } catch (err) {
                showToast(`保存失败: ${err?.message || err}`, "error");
              }
            });
            keyRow.append(keyInput, saveKeyBtn);
            keySec.append(keyRow);
            detail.append(keySec);
          }

          // 模型子区：内置「获取可用模型」按钮 + 模型行列表
          const modelsSec = el("div", "provider-field");
          const modelsHead = el("div", "provider-models-head");
          modelsHead.append(el("div", "provider-field-label", `模型（${(p.models ?? []).length}）`));
          const modelsHeadActs = el("div", "provider-head-actions");
          const testResultEl = el("div", "provider-test-result hidden");
          if (p.hasApiKey) {
            const testBtn = el("button", "ui-btn small", "测试连接");
            testBtn.type = "button";
            testBtn.addEventListener("click", async () => {
              testBtn.disabled = true;
              testBtn.textContent = "测试中…";
              testResultEl.className = "provider-test-result";
              testResultEl.textContent = "正在验证服务端连通性…";
              const t0 = performance.now();
              try {
                const res = await post("/api/models/discover", { providerId: p.id });
                const ms = Math.round(performance.now() - t0);
                const count = Array.isArray(res.models) ? res.models.length : 0;
                testResultEl.className = "provider-test-result ok";
                testResultEl.textContent = `✓ 连接成功（${ms} ms），检测到 ${count} 个可用模型`;
              } catch (err) {
                testResultEl.className = "provider-test-result err";
                testResultEl.textContent = `✗ 连接失败：${err?.message || err}`;
              } finally {
                testBtn.disabled = false;
                testBtn.textContent = "测试连接";
              }
            });
            modelsHeadActs.append(testBtn);
          }
          const discoverBtn = el("button", "ui-btn small", "获取可用模型");
          discoverBtn.type = "button";
          discoverBtn.addEventListener("click", () => {
            closeSettingsModal();
            void openDiscoverModal(p, false);
          });
          const advBtn = el("button", "ui-btn small", "高级配置");
          advBtn.type = "button";
          advBtn.addEventListener("click", () => {
            closeSettingsModal();
            openProviderEditorModal(p, false);
          });
          modelsHeadActs.append(discoverBtn, advBtn);
          modelsHead.append(modelsHeadActs);
          modelsSec.append(modelsHead, testResultEl);

          const mList = el("div", "provider-model-list");
          const providerModels = (state.models ?? []).filter((m) => m.provider === p.id);
          if (providerModels.length === 0) {
            mList.append(el("div", "provider-model-empty", "暂无模型，点击右侧「获取可用模型」拉取。"));
          } else {
            for (const m of providerModels) {
              const mRow = el("button", `provider-model-row${m.active ? " active" : ""}`);
              mRow.type = "button";
              const mLeft = el("div", "provider-model-left");
              mLeft.append(
                el("span", "provider-model-name", formatModelDisplayName(m.model)),
                el("span", "provider-model-id", m.model)
              );
              const mRight = el("span", "provider-model-status", m.active ? "✓ 当前使用" : p.hasApiKey ? "点击切换" : "需密钥");
              mRow.append(mLeft, mRight);
              mRow.addEventListener("click", async () => {
                if (!p.hasApiKey) {
                  showToast(`请先在上方填写 ${p.displayName} 的 API 密钥`, "error");
                  return;
                }
                await selectModelAndThinking(m, undefined);
                renderSettingsPanel("models");
              });
              mList.append(mRow);
            }
          }
          modelsSec.append(mList);
          detail.append(modelsSec);
          card.append(detail);
        }

        listWrap.append(card);
      }
    }
    body.append(listWrap);

    // 底部：添加自定义提供商 + 配置文件索引
    const footerRow = el("div", "settings-models-footer");
    const addBtn = el("button", "ui-btn small", "+ 添加自定义提供商");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => {
      closeSettingsModal();
      openProviderEditorModal(undefined, false);
    });
    footerRow.append(addBtn);

    const modelsPath = state.configFiles?.modelsPath;
    if (modelsPath) {
      const idxBtn = el("button", "link-btn muted-link config-index-link", `配置文件：${modelsPath}`);
      idxBtn.type = "button";
      idxBtn.title = "点击打开或复制配置文件路径";
      idxBtn.addEventListener("click", () => openConfigFilePath(modelsPath));
      footerRow.append(idxBtn);
    }
    body.append(footerRow);
    return;
  }

  if (tab === "archived") {
    titleEl.textContent = "已归档";
    subEl.textContent = "归档的会话已从左侧导航隐藏，可随时取消归档或从磁盘彻底删除。";
    const archivedSet = getArchivedSessionSet();
    const archivedSessions = state.sessions.filter((s) => archivedSet.has(s.sessionId));

    if (archivedSessions.length > 0) {
      const toolbar = el("div", "settings-toolbar");
      if (!archivedDeleteAllConfirming) {
        const restoreAllBtn = el("button", "ui-btn small", "全部取消归档");
        restoreAllBtn.type = "button";
        restoreAllBtn.addEventListener("click", () => {
          saveArchivedSessionSet(new Set());
          renderSessionDrawer();
          renderSettingsPanel("archived");
          showToast("已恢复全部归档会话");
        });
        const deleteAllBtn = el("button", "ui-btn small danger", "全部删除");
        deleteAllBtn.type = "button";
        deleteAllBtn.addEventListener("click", () => {
          archivedDeleteAllConfirming = true;
          renderSettingsPanel("archived");
        });
        toolbar.append(restoreAllBtn, deleteAllBtn);
      } else {
        const warnText = el(
          "span",
          "archived-confirm-hint",
          `确定彻底删除全部 ${archivedSessions.length} 个已归档会话？此操作不可恢复`
        );
        const confirmBtn = el("button", "ui-btn small danger", `确认全部删除 (${archivedSessions.length})`);
        confirmBtn.type = "button";
        const cancelBtn = el("button", "ui-btn small", "取消");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", () => {
          archivedDeleteAllConfirming = false;
          renderSettingsPanel("archived");
        });
        confirmBtn.addEventListener("click", async () => {
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          confirmBtn.textContent = "删除中…";
          const targetIds = archivedSessions.map((s) => s.sessionId);
          try {
            const res = await post("/api/sessions/batch-delete", { sessionIds: targetIds });
            saveArchivedSessionSet(new Set());
            archivedDeleteAllConfirming = false;
            await refreshSessions();
            await refreshState();
            await reloadCurrentMessages();
            renderSettingsPanel("archived");
            const count = typeof res?.deletedCount === "number" ? res.deletedCount : targetIds.length;
            showToast(`已彻底删除 ${count} 个已归档会话`);
          } catch (err) {
            confirmBtn.disabled = false;
            cancelBtn.disabled = false;
            confirmBtn.textContent = `确认全部删除 (${targetIds.length})`;
            showToast(`批量删除失败: ${err?.message || err}`, "error");
          }
        });
        toolbar.append(warnText, confirmBtn, cancelBtn);
      }
      body.append(toolbar);
    } else {
      archivedDeleteAllConfirming = false;
    }

    const listBox = el("div", "settings-card-list");
    if (archivedSessions.length === 0) {
      listBox.append(el("div", "settings-empty", "暂无已归档的会话。你可以在左侧会话行点击 ⋮ 选择「归档会话」。"));
    } else {
      for (const s of archivedSessions) {
        const row = el("div", "settings-row");
        const info = el("div", "settings-row-info");
        const title = (s.preview && s.preview.trim()) ? s.preview.trim() : `会话 ${s.sessionId.slice(0, 8)}`;
        info.append(
          el("div", "settings-row-title", title),
          el("div", "settings-row-desc", `${s.sessionId} · ${s.messageCount} 条消息`)
        );
        const acts = el("div", "settings-row-actions");
        const unarchiveBtn = el("button", "ui-btn small", "取消归档");
        unarchiveBtn.type = "button";
        unarchiveBtn.addEventListener("click", () => unarchiveSessionById(s.sessionId));
        const delBtn = el("button", "ui-btn small danger", "彻底删除");
        delBtn.type = "button";
        delBtn.addEventListener("click", () => void deleteSessionById(s.sessionId));
        acts.append(unarchiveBtn, delBtn);
        row.append(info, acts);
        listBox.append(row);
      }
    }
    body.append(listBox);
    return;
  }

  if (tab === "help") {
    titleEl.textContent = "帮助与命令";
    subEl.textContent = "在输入框输入 `/` 可快速调出指令面板，或通过下方入口查看工具与命令参考。";

    const quickSec = el("div", "settings-section");
    quickSec.append(el("div", "settings-sec-title", "常用斜杠指令"));
    const cmdList = el("div", "settings-card-list");
    const highlights = [
      { cmd: "/plan", desc: "切换至只读规划模式，Logo 与主色变为蓝色" },
      { cmd: "/build", desc: "切换至读写构建模式，Logo 与主色变为紫色" },
      { cmd: "/compact", desc: "压缩历史对话上下文以释放 Token 空间" },
      { cmd: "/fork", desc: "从当前会话派生出独立分支会话" },
      { cmd: "/diff", desc: "查看当前会话产生的文件变更详情" },
      { cmd: "/doctor", desc: "检查工作区环境与安全配置" }
    ];
    for (const h of highlights) {
      const row = el("div", "settings-row");
      const info = el("div", "settings-row-info");
      info.append(el("div", "settings-row-title", h.cmd), el("div", "settings-row-desc", h.desc));
      row.append(info);
      cmdList.append(row);
    }
    quickSec.append(cmdList);
    body.append(quickSec);

    const moreRow = el("div", "settings-toolbar");
    const toolsBtn = el("button", "ui-btn small", "打开插件与工具");
    toolsBtn.type = "button";
    toolsBtn.addEventListener("click", () => { closeSettingsModal(); void openPluginsPage("tools"); });
    const fullHelpBtn = el("button", "ui-btn small", "打开完整命令面板");
    fullHelpBtn.type = "button";
    fullHelpBtn.addEventListener("click", () => { closeSettingsModal(); openHelpModal(); });
    moreRow.append(toolsBtn, fullHelpBtn);
    body.append(moreRow);
    return;
  }

  if (tab === "plugins") {
    titleEl.textContent = "插件";
    subEl.textContent = `当前已注册 ${(state.plugins ?? []).length} 个插件与工具模块。`;
    const listBox = el("div", "settings-card-list");
    const row = el("div", "settings-row");
    const info = el("div", "settings-row-info");
    info.append(el("div", "settings-row-title", "管理内置工具与扩展插件"), el("div", "settings-row-desc", "统一查看、启用/停用或热重载所有插件与工具"));
    const btn = el("button", "ui-btn primary small", "打开插件页面");
    btn.type = "button";
    btn.addEventListener("click", () => {
      closeSettingsModal();
      void openPluginsPage();
    });
    row.append(info, btn);
    listBox.append(row);
    body.append(listBox);
    return;
  }

  // about
  titleEl.textContent = "环境与更新";
  subEl.textContent = "查看当前版本、工作区路径并执行环境自检或检查更新。";
  const listBox = el("div", "settings-card-list");
  const verRow = el("div", "settings-row");
  verRow.append(
    (() => {
      const i = el("div", "settings-row-info");
      i.append(el("div", "settings-row-title", `${state.brand?.productName || "LinCode"} ${state.version ? `v${state.version}` : ""}`), el("div", "settings-row-desc", state.cwd || ""));
      return i;
    })(),
    (() => {
      const a = el("div", "settings-row-actions");
      const docBtn = el("button", "ui-btn small", "环境自检");
      docBtn.type = "button";
      docBtn.addEventListener("click", () => { closeSettingsModal(); void openDoctorModal(); });
      const updBtn = el("button", "ui-btn primary small", "检查更新");
      updBtn.type = "button";
      updBtn.addEventListener("click", () => { closeSettingsModal(); void openUpdateModal(); });
      a.append(docBtn, updBtn);
      return a;
    })()
  );
  listBox.append(verRow);
  body.append(listBox);
}

async function renderPluginSettingsPanel(section, titleEl, subEl, body, preloadedData = null) {
  titleEl.textContent = section.title || section.navLabel;
  subEl.textContent = section.description || "";
  body.replaceChildren(el("div", "settings-empty", "正在检测当前配置状态…"));

  let data = preloadedData;
  if (!data) {
    try {
      data = await api(section.statusApiPath);
    } catch (err) {
      body.replaceChildren(el("div", "settings-empty", `加载失败: ${err?.message || err}`));
      return;
    }
  }

  body.replaceChildren();

  // 1. 当前状态卡片
  const statusSec = el("div", "settings-section");
  statusSec.append(el("div", "settings-sec-title", "当前状态"));
  const statusCard = el("div", "settings-card-list");
  const statusRow = el("div", "settings-row");
  const statusInfo = el("div", "settings-row-info");
  const titleLine = el("div", "settings-row-title-line");
  const level = data.statusLevel || (data.ok ? "ok" : "error");
  titleLine.append(
    el("span", `settings-pill ${level}`, data.statusBadge || (data.ok ? "已就绪" : "未配置")),
    el("span", "settings-row-title", data.statusText || (data.ok ? "配置正常" : "尚未配置"))
  );
  statusInfo.append(titleLine);
  if (data.detail) {
    const desc = el("div", "settings-row-desc settings-desc-wrap", data.detail);
    statusInfo.append(desc);
  }
  statusRow.append(statusInfo);
  statusCard.append(statusRow);
  statusSec.append(statusCard);

  if (Array.isArray(data.guide) && data.guide.length > 0) {
    const guideBox = el("div", "settings-guide");
    for (const line of data.guide) {
      guideBox.append(el("div", "settings-guide-line", String(line)));
    }
    statusSec.append(guideBox);
  }
  body.append(statusSec);

  // 2. 配置表单与操作按钮
  const formSec = el("div", "settings-section");
  formSec.append(el("div", "settings-sec-title", "路径与配置"));
  const formCard = el("div", "settings-card-list");
  const fieldInputs = new Map();
  const initialValues = data.values && typeof data.values === "object" ? data.values : {};

  for (const field of section.fields ?? []) {
    const fieldRow = el("div", "settings-field-stack");
    fieldRow.append(el("div", "settings-row-title", field.label));
    if (field.description) {
      fieldRow.append(el("div", "settings-row-desc settings-desc-wrap", field.description));
    }
    const input = document.createElement("input");
    input.type = "text";
    input.className = "ui-input";
    input.autocomplete = "off";
    input.placeholder = field.placeholder || "";
    input.value = typeof initialValues[field.key] === "string" ? initialValues[field.key] : "";
    fieldInputs.set(field.key, input);
    fieldRow.append(input);
    formCard.append(fieldRow);
  }
  formSec.append(formCard);

  const toolbar = el("div", "settings-toolbar");
  const saveBtn = el("button", "ui-btn primary small", section.saveLabel || "测试并保存");
  saveBtn.type = "button";
  const submitValues = async (overrideValues = null) => {
    const values = overrideValues ?? Object.fromEntries(
      Array.from(fieldInputs.entries()).map(([k, inp]) => [k, inp.value.trim()])
    );
    saveBtn.disabled = true;
    try {
      const res = await post(section.saveApiPath, { values });
      showToast(res?.message || (res?.ok ? "配置已保存" : "配置校验未通过"), res?.ok === false ? "error" : "info");
      await renderPluginSettingsPanel(section, titleEl, subEl, body, res?.state ?? null);
    } catch (err) {
      showToast(`保存失败: ${err?.message || err}`, "error");
    } finally {
      saveBtn.disabled = false;
    }
  };
  saveBtn.addEventListener("click", () => void submitValues());
  toolbar.append(saveBtn);

  for (const act of section.actions ?? []) {
    const variantCls = act.variant === "primary" ? "primary " : act.variant === "danger" ? "danger " : "";
    const actBtn = el("button", `ui-btn ${variantCls}small`, act.label);
    actBtn.type = "button";
    actBtn.addEventListener("click", async () => {
      actBtn.disabled = true;
      const origText = actBtn.textContent;
      actBtn.textContent = "处理中…";
      try {
        const res = (act.method || "POST") === "GET" ? await api(act.apiPath) : await post(act.apiPath, {});
        showToast(res?.message || "操作已完成", res?.ok === false ? "error" : "info");
        await renderPluginSettingsPanel(section, titleEl, subEl, body, res?.state ?? null);
      } catch (err) {
        showToast(`操作失败: ${err?.message || err}`, "error");
        actBtn.disabled = false;
        actBtn.textContent = origText;
      }
    });
    toolbar.append(actBtn);
  }
  formSec.append(toolbar);
  body.append(formSec);

  // 3. 自动探测候选列表（如有）
  if (Array.isArray(data.candidates) && data.candidates.length > 0) {
    const candSec = el("div", "settings-section");
    candSec.append(el("div", "settings-sec-title", `已发现的候选路径 (${data.candidates.length})`));
    const candBox = el("div", "settings-card-list");
    const primaryFieldKey = section.fields?.[0]?.key || "cliPath";
    for (const c of data.candidates) {
      const row = el("div", "settings-row");
      const info = el("div", "settings-row-info");
      const line = el("div", "settings-row-title-line");
      line.append(el("span", "settings-row-title", c.path));
      if (c.version) line.append(el("span", "settings-pill ok", `v${c.version}`));
      info.append(line);
      if (c.source) {
        info.append(el("div", "settings-row-desc", c.source));
      }
      const useBtn = el("button", "ui-btn small", c.active ? "当前使用" : "选用此路径");
      useBtn.type = "button";
      useBtn.disabled = Boolean(c.active);
      useBtn.addEventListener("click", () => {
        const inp = fieldInputs.get(primaryFieldKey);
        if (inp) inp.value = c.path;
        void submitValues({ [primaryFieldKey]: c.path });
      });
      row.append(info, useBtn);
      candBox.append(row);
    }
    candSec.append(candBox);
    body.append(candSec);
  }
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

function formatOverviewTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function renderOverviewTelemetry() {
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
}

function initSidebarResizers() {
  const root = document.documentElement;
  const savedLeft = Number(localStorage.getItem("lincode.leftSidebarWidth") || "0");
  const savedRight = Number(localStorage.getItem("lincode.rightSidebarWidth") || "0");
  if (savedLeft >= 180 && savedLeft <= 460) root.style.setProperty("--sidebar-width", `${savedLeft}px`);
  if (savedRight >= 280 && savedRight <= 640) root.style.setProperty("--review-width", `${savedRight}px`);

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
        const clamped = Math.max(minW, Math.min(maxW, Math.round(raw)));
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
  bindHandle("right-resize-handle", "--review-width", "lincode.rightSidebarWidth", "rightSidebarWidth", 280, 640, true);
}

function updateAgentClocks() {
  for (const clock of document.querySelectorAll("#ov-agent-runs [data-start]")) {
    clock.textContent = formatOverviewDuration(Date.now() - Number(clock.dataset.start));
  }
}

function renderAgentRuns() {
  const list = $("ov-agent-runs");
  if (!list) return;
  const runs = state.subagents ?? [];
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
      const icon = s.status === "done" ? "✓" : s.status === "in_progress" ? "◉" : s.status === "failed" ? "✗" : "○";
      const cls = s.status === "done" ? "done" : s.status === "in_progress" ? "active" : s.status === "failed" ? "failed" : "";
      const row = el("div", `ov-step ${cls}`);
      const txt = el("span", "ov-step-text truncate", s.title || s.content || "");
      txt.title = s.title || s.content || "";
      row.append(el("span", "ov-step-ic", icon), txt);
      stepsEl.append(row);
    }
    if (steps.length > 6) {
      stepsEl.append(el("div", "ov-step-more", `还有 ${steps.length - 6} 项…`));
    }
  }

  renderAgentRuns();
  const agentsEl = $("ov-agents-count");
  if (agentsEl) agentsEl.textContent = String((state.subagents ?? []).length);
  renderOverviewTelemetry();
}

const LOCK_ICON_PATHS = [
  "M7 11V7a5 5 0 0 1 10 0v4",
  "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z"
];

const PLUGIN_ICON_PATHS = {
  // Agent 通用工具
  "tool-shell": ["M4 17 10 11 4 5", "M12 19h8"],
  "tool-files-read": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M16 13H8", "M16 17H8"],
  "tool-files-edit": ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
  "tool-files-write": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M12 18v-6", "M9 15h6"],
  "tool-files-delete": ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
  "tool-code-search": ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.35-4.35"],
  "tool-lsp": ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  "tool-document": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"],
  "tool-web": ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M2 12h20", "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"],
  "tool-question": ["M12 17h.01", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z"],
  "tool-calculator": ["M4 2h16v20H4z", "M8 6h8", "M8 12h2", "M14 12h2", "M8 16h2", "M14 16h2"],
  "tool-native-c": ["M6 6h12v12H6z", "M9 2v4", "M15 2v4", "M9 18v4", "M15 18v4"],
  "subagent": ["M12 8V4H8", "M4 8h16v12H4z", "M9 14h.01", "M15 14h.01"],
  "subagent-external": ["M12 8V4H8", "M4 8h16v12H4z", "m14 14 4 4"],
  "rag-basic": ["m12 2 9 5-9 5-9-5 9-5Z", "m3 12 9 5 9-5"],
  "mcp-client": ["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v4a6 6 0 0 1-12 0V8Z"],
  // 核心插件
  "agent-loop": ["M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8", "M21 3v5h-5"],
  "agent-instructions": ["M4 6h16", "M4 12h10", "M4 18h14"],
  "model-manager": ["m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"],
  "model-mock": ["m12 3-1.9 5.8L3 12l5.8 1.9L12 21l1.9-5.8L21 12l-5.8-1.9Z"],
  "mode-manager": ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3"],
  "policy-mode": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "policy-local": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "policy-readonly": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "tools": ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"],
  "sandbox-local": ["M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"],
  "sandbox-docker": ["M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"],
  "sandbox-remote": ["M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"],
  "context-basic": ["M22 12h-4l-3 9L9 3l-3 9H2"],
  "compaction-basic": ["M4 14h6v6", "M20 10h-6V4", "m14 10 7-7", "m3 21 7-7"],
  "storage-jsonl": ["M12 5a9 3 0 1 0 0 6 9 3 0 1 0 0-6Z", "M3 5v14a9 3 0 0 0 18 0V5"],
  "session-memory": ["M12 5a9 3 0 1 0 0 6 9 3 0 1 0 0-6Z", "M3 5v14a9 3 0 0 0 18 0V5"],
  "session-manager": ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"],
  "task-plan": ["M9 11l3 3L22 4", "M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"],
  "loop-guard": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z", "M12 8v4", "M12 16h.01"],
  "plugin-manager": ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M14 14h7v7h-7z", "M3 14h7v7H3z"],
  "web-ui": ["M3 3h18v18H3z", "M3 9h18", "M9 21V9"],
  // 系统与扩展
  "commands": ["M4 17 10 11 4 5", "M12 19h8"],
  "hooks": ["M13 2 3 14h9l-1 8 10-12h-9l1-8Z"],
  "trajectory": ["M22 12h-4l-3 9L9 3l-3 9H2"],
  "plugin-builder": ["M12 3v3", "M12 18v3", "m4.93 4.93 2.12 2.12", "m16.95 16.95 2.12 2.12", "M2 12h3", "M19 12h3"],
  "updater": ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"]
};

const DEFAULT_ICON_BY_CAT = {
  tools: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"],
  core: ["M12 2v4", "M12 18v4", "m4.93 4.93 2.83 2.83", "m16.24 16.24 2.83 2.83", "M2 12h4", "M18 12h4"],
  other: ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M14 14h7v7h-7z", "M3 14h7v7H3z"]
};

function resolvePluginIconPaths(p, cat) {
  if (Array.isArray(p?.icon) && p.icon.length > 0 && p.icon.every((d) => typeof d === "string" && d.trim() !== "")) {
    return p.icon;
  }
  return PLUGIN_ICON_PATHS[p.id] || DEFAULT_ICON_BY_CAT[cat] || DEFAULT_ICON_BY_CAT.other;
}

let expandedCatalogToolName = null;

const PLUGIN_FRIENDLY_META = {
  // 核心插件
  "agent-loop": { title: "Agent 循环", desc: "控制多步工具调用、预算收尾与上下文流转", color: "#a855f7", cat: "core" },
  "agent-instructions": { title: "动态指令注入", desc: "按阶段与规则向模型动态提供系统指令", color: "#8b5cf6", cat: "core" },
  "model-manager": { title: "统一模型管理器", desc: "管理服务商、API 密钥、思考强度与模型热切换", color: "#a78bfa", cat: "core" },
  "model-mock": { title: "离线模拟模型", desc: "无凭据或测试场景下的本地 Mock 回复适配器", color: "#94a3b8", cat: "core" },
  "mode-manager": { title: "运行模式管理", desc: "管理 Build 读写模式与 Plan 只读规划模式切换", color: "#7c3aed", cat: "core" },
  "policy-mode": { title: "权限与审批策略", desc: "管控读写权限档位、保护路径与操作审批边界", color: "#f59e0b", cat: "core" },
  "policy-local": { title: "本地权限策略", desc: "为本地工作区提供基础安全执行边界", color: "#f59e0b", cat: "core" },
  "policy-readonly": { title: "只读安全策略", desc: "严格拦截所有写入与命令执行的只读策略", color: "#f59e0b", cat: "core" },
  "tools": { title: "工具执行流水线", desc: "统一负责工具注册、参数修复校验、超时与脱敏", color: "#6366f1", cat: "core" },
  "sandbox-local": { title: "本地执行沙箱", desc: "提供受工作区与环境变量隔离的本地命令沙箱", color: "#64748b", cat: "core" },
  "sandbox-docker": { title: "Docker 容器沙箱", desc: "在隔离的 Docker 容器内执行命令", color: "#0ea5e9", cat: "core" },
  "sandbox-remote": { title: "远程执行沙箱", desc: "将命令执行委托给远程受控环境", color: "#0ea5e9", cat: "core" },
  "context-basic": { title: "上下文预算裁剪", desc: "按模型窗口动态投影历史消息并提升缓存命中率", color: "#8b5cf6", cat: "core" },
  "compaction-basic": { title: "上下文自动压缩", desc: "长对话达到阈值时自动摘要压缩早期历史", color: "#8b5cf6", cat: "core" },
  "context-nested-rules": { title: "嵌套规则加载", desc: "按子目录自动加载就近 AGENTS/GEMINI 规则", color: "#8b5cf6", cat: "core" },
  "storage-jsonl": { title: "JSONL 会话存储", desc: "本地持久化对话记录、崩溃恢复与增量追加", color: "#64748b", cat: "core" },
  "session-memory": { title: "内存会话存储", desc: "轻量化非持久化内存会话后端", color: "#64748b", cat: "core" },
  "session-manager": { title: "会话管理", desc: "支持会话列表、搜索、分叉、导出与删除", color: "#6366f1", cat: "core" },
  "task-plan": { title: "任务规划与变更追踪", desc: "维护结构化步骤清单、文件 Diff 台账与 /undo 快照", color: "#3b82f6", cat: "core" },
  "loop-guard": { title: "重复调用循环守卫", desc: "检测连续相同参数工具调用并注入纠偏提醒", color: "#eab308", cat: "core" },
  "plugin-manager": { title: "插件管理器", desc: "支持插件发现、热重载、动态开关与状态持久化", color: "#a855f7", cat: "core" },
  "web-ui": { title: "桌面与 Web 控制面", desc: "提供本地 HTTP/SSE 接口与桌面工作台界面", color: "#a78bfa", cat: "core" },
  "cli-tui": { title: "全屏终端界面 (TUI)", desc: "提供交互式终端工作台、快捷键与弹窗渲染", color: "#6366f1", cat: "core" },
  "cli": { title: "基础 CLI 交互", desc: "提供简洁的命令行问答交互入口", color: "#64748b", cat: "core" },
  "dialog-selector": { title: "弹窗选择服务", desc: "为终端命令提供可搜索的交互式模态弹窗", color: "#6366f1", cat: "core" },
  "approval-tui": { title: "终端审批交互", desc: "在终端中渲染文件修改与命令执行审批确认", color: "#f59e0b", cat: "core" },
  "approval-deny": { title: "默认拒绝审批", desc: "无人值守场景下自动拒绝需人工确认的操作", color: "#ef4444", cat: "core" },
  // 内置工具
  "tool-shell": { title: "终端命令", desc: "在受控沙箱内执行本地 Shell / PowerShell 与后台任务", color: "#64748b", cat: "tools" },
  "tool-files-read": { title: "文件与图片读取", desc: "安全读取源码、目录、哈希比对与多模态图片", color: "#10b981", cat: "tools" },
  "tool-files-edit": { title: "文件精准编辑", desc: "对已有文件执行单点/批量差分替换与缩进容错", color: "#10b981", cat: "tools" },
  "tool-files-write": { title: "文件创建与写入", desc: "原子写入、目录创建及安全复制/移动文件", color: "#10b981", cat: "tools" },
  "tool-files-delete": { title: "文件安全删除", desc: "受审批保护的结构化文件与目录删除能力", color: "#ef4444", cat: "tools" },
  "tool-code-search": { title: "代码检索 (Glob/Grep)", desc: "按修改时间检索文件并支持上下文行正则搜索", color: "#8b5cf6", cat: "tools" },
  "tool-lsp": { title: "代码语言服务 (LSP)", desc: "提供类型诊断、跳转定义、引用查找与悬停提示", color: "#6366f1", cat: "tools" },
  "tool-document": { title: "文档解析与生成", desc: "读取、导出与转换 PDF、Word、Excel、PPT 文档", color: "#f59e0b", cat: "tools" },
  "tool-web": { title: "网页搜索与抓取", desc: "联网检索（Tavily/Brave/Exa/DDG）与安全抓取网页", color: "#06b6d4", cat: "tools" },
  "tool-question": { title: "交互式提问", desc: "需求不明确时向用户发起结构化选项确认", color: "#ec4899", cat: "tools" },
  "tool-calculator": { title: "数值计算器", desc: "执行安全的本地数学表达式求值", color: "#14b8a6", cat: "tools" },
  "tool-native-c": { title: "原生 C 桥接工具", desc: "调用受控的本地原生扩展能力", color: "#64748b", cat: "tools" },
  "subagent": { title: "子智能体", desc: "派发独立上下文子代理并发执行调研或审核任务", color: "#3b82f6", cat: "tools" },
  "subagent-external": { title: "外部子智能体适配", desc: "桥接外部 CLI 智能体后端协同执行子任务", color: "#3b82f6", cat: "tools" },
  "rag-basic": { title: "工作区语义检索 (RAG)", desc: "基于 BM25 与向量的混合代码语义检索", color: "#8b5cf6", cat: "tools" },
  "mcp-client": { title: "MCP 协议客户端", desc: "连接外部 MCP 工具服务器、资源与提示模板", color: "#0ea5e9", cat: "tools" },
  // 其他分类
  "commands": { title: "斜杠命令注册中心", desc: "统一管理 /help、/models、/plugins 等交互命令", color: "#64748b", cat: "other" },
  "hooks": { title: "生命周期钩子", desc: "支持 PreToolUse / PostToolUse / TurnEnd 外部脚本", color: "#f97316", cat: "other" },
  "trajectory": { title: "执行轨迹记录", desc: "采集每回合步骤、耗时、策略决策与 Token 消耗", color: "#06b6d4", cat: "other" },
  "plugin-builder": { title: "插件构建器", desc: "通过对话自动生成并热挂载自定义插件", color: "#d946ef", cat: "other" },
  "updater": { title: "框架更新服务", desc: "检查与安装 LinCode 运行时及受管文件更新", color: "#64748b", cat: "other" }
};

const BUILTIN_PLUGIN_CAT_MAP = Object.fromEntries(
  Object.entries(PLUGIN_FRIENDLY_META).map(([id, meta]) => [id, meta.cat])
);

function resolvePluginDisplay(p, catMeta) {
  const meta = PLUGIN_FRIENDLY_META[p.id];
  const cat = catMeta?.id || meta?.cat || "other";
  const title = (typeof p.displayName === "string" && p.displayName.trim()) || meta?.title || p.id;
  const fallbackDesc = p.modulePath ? `模块 · ${p.modulePath}` : `v${p.version || "1.0.0"}`;
  const desc = (typeof p.description === "string" && p.description.trim()) || meta?.desc || fallbackDesc;
  const color = sanitizeAccentColor(p.color) || meta?.color || catMeta?.color || "#8b5cf6";
  return { title, desc, color, cat };
}

async function openPluginsPage(tab = "all") {
  pluginsViewOpen = true;
  pluginsActiveTab = tab === "local" ? "other" : tab;
  closeContextMenu();
  closeModelPopup();
  togglePermPopup(false);
  document.querySelectorAll(".plugins-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-plugins-tab") === pluginsActiveTab);
  });
  syncViewMode();
  await refreshPlugins();
  renderPluginsPage();
}

function openAddPluginGuideModal() {
  const builder = (state.plugins ?? []).find((p) => p.id === "plugin-builder");
  const builderEnabled = Boolean(builder?.enabled);
  state.modalStack = [];
  state.modal = {
    title: "添加插件",
    subtitle: "支持本地自动发现插件或使用插件构建器对话生成",
    size: "medium",
    items: [
      {
        id: "enable-builder",
        label: builderEnabled ? "插件构建器已启用" : "启用插件构建器 (plugin-builder)",
        description: `启用后可直接在对话中描述需求，让 ${state.brand?.productName || "LinCode"} 自动编写并热挂载插件`,
        badge: builderEnabled ? "已启用" : "点击启用"
      },
      {
        id: "local-dir",
        label: `本地插件目录 (${state.brand?.stateDir || ".lincode"}/plugins/)`,
        description: `将符合契约的 .ts / .js 插件文件放入当前工作区 ${state.brand?.stateDir || ".lincode"}/plugins/ 后点击「刷新」即可自动加载`
      }
    ],
    onSelect: async (item) => {
      if (item.id === "enable-builder" && !builderEnabled) {
        try {
          await post("/api/plugins/plugin-builder/toggle", { enabled: true });
          showToast("已启用插件构建器");
          closeModal();
          await refreshPlugins();
          renderPluginsPage();
        } catch (err) {
          showToast(`启用失败: ${err?.message || err}`, "error");
        }
      } else {
        closeModal();
      }
    }
  };
  state.modalSelectedIdx = 0;
  renderModal();
}

function renderPluginsPage() {
  updatePluginsBackButton();
  const body = $("plugins-page-body");
  if (!body) return;
  body.replaceChildren();

  const kw = ($("plugins-search-input")?.value ?? "").trim().toLowerCase();
  const allPlugins = state.plugins ?? [];
  const allPanels = Array.isArray(state.panels) ? state.panels : [];

  const categories = buildPluginCategories(allPlugins, state.pluginCatalog, BUILTIN_PLUGIN_CAT_MAP);
  const catalogTools = state.pluginTools ?? [];
  const hasToolCatalog = catalogTools.length > 0;
  const validTabs = new Set(["all", ...categories.map((c) => c.id), ...(hasToolCatalog ? ["tool-catalog"] : [])]);
  if (!validTabs.has(pluginsActiveTab)) {
    pluginsActiveTab = "all";
  }

  const tabsEl = $("plugins-tabs");
  if (tabsEl) {
    const tabBtns = [];
    const makeTab = (id, label, extraClass = "") => {
      const btn = el("button", `plugins-tab${extraClass}${id === pluginsActiveTab ? " active" : ""}`, label);
      btn.type = "button";
      btn.setAttribute("data-plugins-tab", id);
      return btn;
    };
    tabBtns.push(makeTab("all", `全部 (${allPlugins.length})`));
    for (const cat of categories) {
      tabBtns.push(makeTab(cat.id, `${cat.label} (${cat.plugins.length})`));
    }
    if (hasToolCatalog) {
      const catalogTitle = state.pluginCatalog?.toolCatalogTitle || "工具目录";
      tabBtns.push(makeTab("tool-catalog", `${catalogTitle} (${catalogTools.length})`, " is-catalog"));
    }
    tabsEl.replaceChildren(...tabBtns);
  }

  const matchesSearch = (p, catMeta) => {
    if (!kw) return true;
    const disp = resolvePluginDisplay(p, catMeta);
    const hay = [p.id, disp.title, disp.desc, catMeta?.label, catMeta?.title, ...(p.tools ?? [])].join(" ").toLowerCase();
    return hay.includes(kw);
  };

  const renderToolCatalogView = () => {
    const sections = buildToolCatalogSections(catalogTools, kw, state.pluginCatalog?.toolCatalogStages);
    let count = 0;
    for (const stage of sections) {
      const sec = el("div", "plugins-section");
      const head = el("div", "plugins-sec-head");
      const headLeft = el("div", "plugins-sec-head-left");
      const dot = el("span", "plugins-cat-dot");
      dot.style.background = stage.color;
      headLeft.append(
        dot,
        el("span", "plugins-sec-title", stage.title),
        el("span", "plugins-sec-count", String(stage.tools.length))
      );
      head.append(headLeft);
      sec.append(head);

      const grid = el("div", "plugins-card-grid");
      for (const tool of stage.tools) {
        const isExpanded = expandedCatalogToolName === tool.name;
        const card = el("div", `catalog-tool-card${isExpanded ? " expanded" : ""}`);
        const top = el("div", "catalog-tool-card-top");
        top.append(
          el("span", "catalog-tool-card-title", tool.summary || tool.name),
          el("span", "catalog-tool-card-group", tool.groupLabel)
        );
        const nameLine = el("div", "catalog-tool-card-name", tool.name);
        card.append(top, nameLine);
        if (isExpanded && tool.description) {
          card.append(el("div", "catalog-tool-card-desc", tool.description));
        }
        card.addEventListener("click", () => {
          expandedCatalogToolName = isExpanded ? null : tool.name;
          renderPluginsPage();
        });
        grid.append(card);
        count++;
      }
      sec.append(grid);
      body.append(sec);
    }
    return count;
  };

  const renderSection = (catMeta) => {
    const filteredItems = catMeta.plugins
      .filter((p) => matchesSearch(p, catMeta))
      .sort((a, b) => Number(Boolean(a.protected)) - Number(Boolean(b.protected)));
    if (filteredItems.length === 0) return 0;

    const sec = el("div", `plugins-section cat-${catMeta.id}`);
    const head = el("div", "plugins-sec-head");
    const headLeft = el("div", "plugins-sec-head-left");
    const dot = el("span", "plugins-cat-dot");
    dot.style.background = catMeta.color;
    headLeft.append(
      dot,
      el("span", "plugins-sec-title", catMeta.title),
      el("span", "plugins-sec-count", String(filteredItems.length))
    );
    head.append(headLeft);
    sec.append(head);

    const grid = el("div", "plugins-card-grid");
    for (const p of filteredItems) {
      const disp = resolvePluginDisplay(p, catMeta);
      const isExpanded = expandedPluginId === p.id;
      const isDisabled = !p.protected && !p.enabled;
      const card = el("div", `plugin-card${isExpanded ? " expanded" : ""}${isDisabled ? " is-disabled" : ""}`);

      const row = el("div", "plugin-card-row");
      const iconBox = el("div", "plugin-icon-box");
      iconBox.style.setProperty("--plugin-color", disp.color);
      iconBox.append(makeSvgPaths(resolvePluginIconPaths(p, catMeta.id), 16));

      const info = el("div", "plugin-card-info");
      const titleLine = el("div", "plugin-card-title-line");
      titleLine.append(el("span", "plugin-card-title", disp.title));
      if (Array.isArray(p.tools) && p.tools.length > 0) {
        titleLine.append(el("span", "plugin-badge-count", `${p.tools.length} 工具`));
      }
      const errText = p.error || p.loadError;
      if (errText) titleLine.append(el("span", "plugin-badge-err", "异常"));
      info.append(titleLine, el("div", "plugin-card-desc", errText || disp.desc));

      const right = el("div", "plugin-card-right");
      if (!p.protected) {
        const sw = el("button", `plugin-switch${p.enabled ? " on" : ""}`);
        sw.type = "button";
        sw.setAttribute("role", "switch");
        sw.setAttribute("aria-checked", p.enabled ? "true" : "false");
        sw.title = p.enabled ? "点击禁用" : "点击启用";
        sw.append(el("span", "plugin-switch-thumb"));
        sw.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          try {
            await post(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, { enabled: !p.enabled });
            showToast(`${disp.title} 已${!p.enabled ? "启用" : "禁用"}`);
            await refreshPlugins();
            await refreshState();
            renderPluginsPage();
          } catch (err) {
            showToast(`切换失败: ${err?.message || err}`, "error");
          }
        });
        right.append(sw);
      } else {
        const lock = el("span", "plugin-lock-icon");
        lock.title = "核心底座（受保护）";
        lock.append(makeSvgPaths(LOCK_ICON_PATHS, 14));
        right.append(lock);
      }

      row.append(iconBox, info, right);
      row.addEventListener("click", () => {
        expandedPluginId = isExpanded ? null : p.id;
        renderPluginsPage();
      });
      card.append(row);

      if (isExpanded) {
        const detail = el("div", "plugin-card-detail");
        const metaRow = el("div", "plugin-detail-meta");
        metaRow.append(
          el("span", "", `ID: ${p.id}`),
          el("span", "", `版本: v${p.version || "1.0.0"}`),
          el("span", "", `来源: ${p.source || "builtin"}`),
          el("span", "", `状态: ${p.state || (p.enabled ? "active" : "disabled")}`)
        );
        if (p.modulePath) {
          metaRow.append(el("span", "plugin-detail-path", `路径: ${p.modulePath}`));
        }
        detail.append(metaRow);

        const pluginPanels = allPanels.filter((panel) => panel.pluginId === p.id);
        if (pluginPanels.length > 0) {
          const panelWrap = el("div", "plugin-detail-tools");
          panelWrap.append(el("span", "plugin-detail-label", "工作台面板："));
          for (const panel of pluginPanels) {
            panelWrap.append(el("span", "plugin-tool-tag", panel.title || panel.id));
          }
          detail.append(panelWrap);
        }

        if (Array.isArray(p.provides) && p.provides.length > 0) {
          const pWrap = el("div", "plugin-detail-tools");
          pWrap.append(el("span", "plugin-detail-label", "提供服务："));
          for (const sName of p.provides) {
            pWrap.append(el("span", "plugin-tool-tag", sName));
          }
          detail.append(pWrap);
        }

        if (Array.isArray(p.tools) && p.tools.length > 0) {
          const tWrap = el("div", "plugin-detail-tools");
          tWrap.append(el("span", "plugin-detail-label", "提供工具："));
          for (const tName of p.tools) {
            tWrap.append(el("span", "plugin-tool-tag", tName));
          }
          detail.append(tWrap);
        }

        const acts = el("div", "plugin-detail-actions");
        if (!p.protected && p.enabled) {
          const reloadBtn = el("button", "ui-btn small", "热重载");
          reloadBtn.type = "button";
          reloadBtn.addEventListener("click", async () => {
            try {
              await post(`/api/plugins/${encodeURIComponent(p.id)}/reload`, {});
              showToast(`已热重载 ${disp.title}`);
              await refreshPlugins();
              renderPluginsPage();
            } catch (err) {
              showToast(`热重载失败: ${err?.message || err}`, "error");
            }
          });
          acts.append(reloadBtn);
        }
        if (acts.childElementCount > 0) detail.append(acts);
        card.append(detail);
      }

      grid.append(card);
    }
    sec.append(grid);
    body.append(sec);
    return filteredItems.length;
  };

  let renderedCount = 0;
  if (pluginsActiveTab === "tool-catalog") {
    renderedCount = renderToolCatalogView();
  } else {
    for (const cat of categories) {
      if (pluginsActiveTab === "all" || pluginsActiveTab === cat.id) {
        renderedCount += renderSection(cat);
      }
    }
  }

  if (renderedCount === 0) {
    body.append(el("div", "settings-empty", kw ? "没有匹配的插件或工具" : "当前分类下暂无插件"));
  }
}

function toggleDrawer(force) {
  const backdrop = $("drawer-backdrop");
  if (window.innerWidth < 900) {
    const open = force !== undefined ? force : !document.body.classList.contains("drawer-open");
    document.body.classList.toggle("drawer-open", open);
    backdrop?.classList.toggle("hidden", !open);
  } else {
    const collapsed = force !== undefined ? !force : !document.body.classList.contains("collapse-left");
    document.body.classList.toggle("collapse-left", collapsed);
    backdrop?.classList.add("hidden");
  }
}

function bindEvents() {
  let lastEnterSubmitAt = 0;
  const markEnterSubmitted = () => {
    lastEnterSubmitAt = Date.now();
  };

  const attachBtn = $("attach-btn");
  const attachInput = $("attach-file-input");
  if (attachBtn && attachInput) {
    attachBtn.addEventListener("click", () => attachInput.click());
    attachInput.addEventListener("change", () => {
      void handleSelectedFiles(attachInput.files).finally(() => {
        attachInput.value = "";
      });
    });
  }

  const input = $("chat-input");
  input.addEventListener("compositionstart", () => { state.imeComposing = true; });
  input.addEventListener("compositionend", () => { state.imeComposing = false; });
  input.addEventListener("beforeinput", (ev) => {
    if (ev.inputType === "insertLineBreak" && Date.now() - lastEnterSubmitAt < 120) {
      ev.preventDefault();
    }
  });
  input.addEventListener("input", () => {
    // 拦截 Enter 提交后由浏览器/自动化注入的残留换行符，确保输入框彻底归空并恢复 placeholder
    if (Date.now() - lastEnterSubmitAt < 120 && input.value.trim() === "" && input.value !== "") {
      input.value = "";
    }
    autoResizeInput();
    updateSlashPopupFromInput();
  });

  // 支持 Ctrl+V 直接粘贴剪贴板截图/文件
  input.addEventListener("paste", (ev) => {
    const items = Array.from(ev.clipboardData?.items || []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (files.length > 0) {
      ev.preventDefault();
      void handleSelectedFiles(files);
    }
  });

  // 支持拖拽图片/Office/PDF/代码文件到输入卡片
  const inputCard = $("input-card");
  if (inputCard) {
    inputCard.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      inputCard.classList.add("drag-over");
    });
    inputCard.addEventListener("dragleave", () => {
      inputCard.classList.remove("drag-over");
    });
    inputCard.addEventListener("drop", (ev) => {
      ev.preventDefault();
      inputCard.classList.remove("drag-over");
      const files = ev.dataTransfer?.files;
      if (files && files.length > 0) {
        void handleSelectedFiles(files);
      }
    });
  }

  input.addEventListener("keydown", (ev) => {
    if (state.modal) return;
    if (state.imeComposing || ev.isComposing) return;

    if (state.permOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        ev.preventDefault();
        state.permSelectedIdx = (state.permSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + PERMISSION_OPTIONS.length) % PERMISSION_OPTIONS.length;
        renderPermPopup();
        return;
      }
      if (ev.key === "Enter") {
        ev.preventDefault();
        const chosen = PERMISSION_OPTIONS[state.permSelectedIdx];
        togglePermPopup(false);
        if (chosen) void setPermissionMode(chosen.mode);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        togglePermPopup(false);
        return;
      }
    }

    if (state.slashOpen) {
      if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        if (state.slashItems.length > 0) {
          ev.preventDefault();
          state.slashSelectedIdx = (state.slashSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + state.slashItems.length) % state.slashItems.length;
          renderSlashPopup();
          return;
        }
      }
      if (ev.key === "Tab") {
        if (state.slashItems.length > 0) {
          ev.preventDefault();
          const chosen = state.slashItems[state.slashSelectedIdx];
          applyAutocompleteSelection(chosen, false);
          return;
        }
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        const chosen = state.slashItems[state.slashSelectedIdx];
        const curVal = input.value.trim().toLowerCase();
        // 两段式回车：前缀未补全或选中带参命令/参数候选时先补全到输入框；已完整输入时直接放行执行
        if (state.popupKind === "mention" && chosen) {
          ev.preventDefault();
          ev.stopPropagation();
          markEnterSubmitted();
          applyAutocompleteSelection(chosen, false);
          return;
        }
        if (state.popupKind === "slash" && chosen) {
          const argInfo = parseSlashUsageArgs(chosen);
          const alreadyExactNoArg = curVal === chosen.name.toLowerCase() && !argInfo.hasArgs;
          if (!alreadyExactNoArg) {
            ev.preventDefault();
            ev.stopPropagation();
            markEnterSubmitted();
            applyAutocompleteSelection(chosen, false);
            return;
          }
          closeSlashPopup();
        } else if (state.popupKind === "slash_arg" && chosen) {
          const fullWithArg = `${chosen.cmdName} ${chosen.name}`.toLowerCase();
          if (curVal !== fullWithArg) {
            ev.preventDefault();
            ev.stopPropagation();
            markEnterSubmitted();
            applyAutocompleteSelection(chosen, false);
            return;
          }
          closeSlashPopup();
        } else {
          closeSlashPopup();
        }
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeSlashPopup();
        return;
      }
    }

    if (ev.key === "Tab" && !ev.shiftKey && input.value === "") {
      ev.preventDefault();
      const next = state.mode === "plan" ? "build" : "plan";
      void setRuntimeMode(next);
      return;
    }

    if (ev.key === "ArrowUp" && input.selectionStart === 0 && input.selectionEnd === 0 && state.inputHistory.length > 0) {
      ev.preventDefault();
      state.inputHistoryIdx = state.inputHistoryIdx === -1
        ? state.inputHistory.length - 1
        : Math.max(0, state.inputHistoryIdx - 1);
      input.value = state.inputHistory[state.inputHistoryIdx];
      autoResizeInput();
      return;
    }

    if (ev.key === "Enter" && !ev.shiftKey) {
      ev.preventDefault();
      ev.stopPropagation();
      if (state.isRunning) return;
      markEnterSubmitted();
      void sendCurrentInput();
    }
  });

  // 全局键盘热键（与 cli-tui 对齐）
  document.addEventListener("keydown", (ev) => {
    if (state.modal) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeModal(state.modalStack.length > 0);
        return;
      }
      if (ev.ctrlKey && ev.key.toLowerCase() === "k" && state.modal.title?.startsWith("模型切换")) {
        ev.preventDefault();
        const sel = getCurrentSelectedModalItem();
        if (sel?.entry?.envNames?.length) openApiKeyModal(sel.entry, true);
        return;
      }
      if (!state.modal.inputMode && state.modal.items) {
        const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
        if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
          ev.preventDefault();
          if (selectable.length > 0) {
            state.modalSelectedIdx = (state.modalSelectedIdx + (ev.key === "ArrowDown" ? 1 : -1) + selectable.length) % selectable.length;
            renderModal();
          }
          return;
        }
        if (ev.key === "Enter" && !state.imeComposing) {
          ev.preventDefault();
          const sel = selectable[state.modalSelectedIdx];
          if (sel) state.modal.onSelect?.(sel);
          return;
        }
      }
      return;
    }

    if (handlePromptDockKey(ev)) return;

    if (ev.key === "Tab" && ev.shiftKey) {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "p") {
      ev.preventDefault();
      togglePermPopup();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "b") {
      ev.preventDefault();
      if (window.innerWidth <= 960) document.body.classList.toggle("force-show-right");
      else document.body.classList.toggle("collapse-right");
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "o") {
      ev.preventDefault();
      toggleAllToolOutputs();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "e") {
      ev.preventDefault();
      toggleAllToolGroups();
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "g") {
      ev.preventDefault();
      openDiffModal(state.selectedFileIndex);
      return;
    }
    if (ev.key === "F1" || (ev.altKey && ev.key.toLowerCase() === "k")) {
      ev.preventDefault();
      openKeysModal();
      return;
    }
    if (ev.altKey && ev.key.toLowerCase() === "s") {
      ev.preventDefault();
      toggleDrawer();
      return;
    }
    if (ev.key === "Escape" && pluginsViewOpen && $("settings-modal")?.classList.contains("hidden")) {
      ev.preventDefault();
      closePluginsPage();
      return;
    }
    if (ev.key === "Escape" && state.isRunning) {
      ev.preventDefault();
      void sendCurrentInput();
    }
  });

  // 弹窗过滤与输入提交
  $("dialog-search-input")?.addEventListener("input", (ev) => {
    state.modalSearch = ev.target.value;
    state.modalSelectedIdx = 0;
    renderModal();
  });
  $("dialog-value-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
      ev.preventDefault();
      state.modal?.onSubmitInput?.(ev.target.value);
    }
  });
  $("dialog-value-submit")?.addEventListener("click", () => {
    state.modal?.onSubmitInput?.($("dialog-value-input").value);
  });
  $("dialog-back-btn")?.addEventListener("click", () => closeModal(true));
  $("dialog-close-btn")?.addEventListener("click", () => closeModal(false));

  // 时间线滚动侦听 + Jump to latest（支持流式输出期间随时自由上滑查看历史）
  const timeline = $("timeline");
  timeline?.addEventListener("wheel", (ev) => {
    if (ev.deltaY < 0) {
      state.userScrolledUp = true;
      updateJumpLatestPill();
    }
  }, { passive: true });
  let touchStartY = 0;
  timeline?.addEventListener("touchstart", (ev) => {
    touchStartY = ev.touches?.[0]?.clientY ?? 0;
  }, { passive: true });
  timeline?.addEventListener("touchmove", (ev) => {
    const curY = ev.touches?.[0]?.clientY ?? 0;
    if (curY > touchStartY + 4) {
      state.userScrolledUp = true;
      updateJumpLatestPill();
    }
  }, { passive: true });
  timeline?.addEventListener("scroll", () => {
    if (isProgrammaticScroll()) return;
    const dist = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    if (dist <= 20) {
      state.userScrolledUp = false;
    } else if (dist > 28) {
      state.userScrolledUp = true;
    }
    updateJumpLatestPill();
  }, { passive: true });
  $("jump-latest-btn")?.addEventListener("click", () => {
    state.userScrolledUp = false;
    scrollTimelineToBottom(timeline);
    updateJumpLatestPill();
  });

  // 按钮绑定
  $("send-btn")?.addEventListener("click", () => void sendCurrentInput());
  $("meta-mode-btn")?.addEventListener("click", () => {
    const next = state.mode === "plan" ? "build" : "plan";
    void setRuntimeMode(next);
  });
  $("meta-model-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void toggleModelPopup("models");
  });
  $("meta-thinking-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void toggleModelPopup("thinking");
  });
  $("meta-perm-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeModelPopup();
    togglePermPopup();
  });
  $("settings-open-config-btn")?.addEventListener("click", () => openConfigFilePath());
  $("settings-close-btn")?.addEventListener("click", closeSettingsModal);
  $("settings-modal")?.addEventListener("click", (ev) => {
    if (ev.target === $("settings-modal")) closeSettingsModal();
  });
  document.querySelectorAll(".settings-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-settings-tab");
      if (tab) void openSettingsModal(tab);
    });
  });
  document.addEventListener("click", (ev) => {
    const ctxMenu = $("context-menu");
    if (ctxMenu && !ctxMenu.classList.contains("hidden") && !ctxMenu.contains(ev.target)) {
      closeContextMenu();
    }
    if (modelPopupMode) {
      const mPopup = $("model-popup");
      const mBtn = $("meta-model-btn");
      const tBtn = $("meta-thinking-btn");
      if (mPopup && !mPopup.contains(ev.target) && !mBtn?.contains(ev.target) && !tBtn?.contains(ev.target)) {
        closeModelPopup();
      }
    }
    if (!state.permOpen) return;
    const popup = $("perm-popup");
    const btn = $("meta-perm-btn");
    if (popup && !popup.contains(ev.target) && btn && !btn.contains(ev.target)) {
      togglePermPopup(false);
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      closeContextMenu();
      closeModelPopup();
      closeSettingsModal();
    }
  });

  $("ov-review-btn")?.addEventListener("click", () => {
    document.body.classList.remove("collapse-right");
    switchReviewTab("changes");
  });
  $("ov-plan-btn")?.addEventListener("click", () => {
    document.body.classList.remove("collapse-right");
    switchReviewTab("tasks");
  });
  $("ov-agents-btn")?.addEventListener("click", () => {
    document.body.classList.remove("collapse-right");
    switchReviewTab("agents");
  });
  $("onboarding-ws-btn")?.addEventListener("click", () => requestSwitchWorkspace(null));
  $("onboarding-model-btn")?.addEventListener("click", () => {
    expandedProviderId = "deepseek";
    void openSettingsModal("models");
  });
  $("welcome-workspace-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openWorkspaceMenu(ev.currentTarget);
  });
  $("welcome-help-link")?.addEventListener("click", () => void openSettingsModal("help"));
  $("welcome-tools-link")?.addEventListener("click", () => void openToolsModal());
  $("open-commands-btn")?.addEventListener("click", openHelpModal);
  $("open-models-btn")?.addEventListener("click", () => void openModelsModal());
  $("toggle-groups-btn")?.addEventListener("click", toggleAllToolGroups);
  $("toggle-tools-btn")?.addEventListener("click", toggleAllToolOutputs);
  $("open-diff-modal-btn")?.addEventListener("click", () => {
    if (document.body.classList.contains("collapse-right")) {
      document.body.classList.remove("collapse-right");
      switchReviewTab("changes");
    } else {
      openDiffModal(state.selectedFileIndex);
    }
  });
  $("toggle-sidebar-btn")?.addEventListener("click", () => {
    document.body.classList.toggle("collapse-right");
  });
  $("sb-diff-expand")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("sb-agents-modal-btn")?.addEventListener("click", () => void openAgentsModal());

  $("open-drawer-btn")?.addEventListener("click", () => toggleDrawer());
  $("welcome-sidebar-btn")?.addEventListener("click", () => toggleDrawer(true));
  $("close-drawer-btn")?.addEventListener("click", () => toggleDrawer(false));
  initSidebarResizers();
  $("drawer-backdrop")?.addEventListener("click", () => toggleDrawer(false));
  $("nav-plugins-btn")?.addEventListener("click", () => {
    if (window.innerWidth < 900) toggleDrawer(false);
    if (pluginsViewOpen) {
      closePluginsPage();
    } else {
      void openPluginsPage();
    }
  });
  $("plugins-back-btn")?.addEventListener("click", closePluginsPage);
  $("plugins-refresh-btn")?.addEventListener("click", async () => {
    try {
      const data = await post("/api/plugins/rescan", {});
      state.plugins = data.plugins ?? [];
      state.pluginTools = data.toolGroups ?? [];
      state.pluginCatalog = data.pluginCatalog ?? null;
      await refreshState();
      renderPluginsPage();
      const parts = [];
      if ((data.discoveredIds ?? []).length > 0) parts.push(`发现 ${data.discoveredIds.length} 个`);
      if ((data.removedIds ?? []).length > 0) parts.push(`移除 ${data.removedIds.length} 个`);
      if ((data.errors ?? []).length > 0) parts.push(`失败 ${data.errors.length} 个`);
      showToast(parts.length > 0 ? `已刷新并重扫插件目录：${parts.join("，")}` : "已扫描并刷新插件列表");
    } catch (err) {
      showToast(`刷新失败: ${err?.message || err}`, "error");
    }
  });
  $("plugins-add-btn")?.addEventListener("click", openAddPluginGuideModal);
  $("plugins-search-input")?.addEventListener("input", renderPluginsPage);
  $("plugins-tabs")?.addEventListener("click", (ev) => {
    const btn = ev.target?.closest?.(".plugins-tab");
    if (!btn) return;
    const tab = btn.getAttribute("data-plugins-tab");
    if (!tab) return;
    pluginsActiveTab = tab;
    renderPluginsPage();
  });
  $("nav-settings-btn")?.addEventListener("click", () => {
    if (window.innerWidth < 900) toggleDrawer(false);
    openSettingsModal();
  });
  $("sidebar-update-btn")?.addEventListener("click", () => {
    if (window.innerWidth < 900) toggleDrawer(false);
    void openUpdateModal("status");
  });
  $("theme-toggle-btn")?.addEventListener("click", toggleThemeQuick);
  $("workspace-group-toggle")?.addEventListener("click", (ev) => {
    const btn = ev.currentTarget;
    const expanded = btn.getAttribute("aria-expanded") !== "false";
    btn.setAttribute("aria-expanded", expanded ? "false" : "true");
    $("session-list")?.classList.toggle("hidden", expanded);
  });
  document.querySelectorAll(".review-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.getAttribute("data-review-tab");
      if (tab) switchReviewTab(tab);
    });
  });
  document.querySelectorAll(".prompt-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const draft = btn.getAttribute("data-draft") || "";
      const input = $("chat-input");
      if (!input || !draft) return;
      input.value = draft;
      input.dispatchEvent(new Event("input"));
      input.focus();
    });
  });
  $("session-filter")?.addEventListener("input", renderSessionDrawer);
  $("drawer-new-session")?.addEventListener("click", () => void createNewTaskSession());
  $("ws-new-task-btn")?.addEventListener("click", () => void createNewTaskSession());
  setInterval(() => {
    if (document.visibilityState === "visible" && $("context-menu")?.classList.contains("hidden")) {
      renderSessionDrawer();
    }
  }, 60_000);
  $("drawer-sessions-modal")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openProjectContextMenu(ev.currentTarget);
  });

  const submitToken = async () => {
    const value = $("token-input").value.trim();
    if (!value) return;
    setToken(value);
    try {
      await api("/api/state");
      $("token-error").textContent = "";
      $("token-gate").classList.add("hidden");
      await bootstrap();
    } catch {
      clearToken();
      $("token-error").textContent = "令牌无效，请核对启动横幅后重试。";
    }
  };
  $("token-submit")?.addEventListener("click", () => void submitToken());
  $("token-input")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void submitToken();
    }
  });
}

// ── 启动 ─────────────────────────────────────────────────────────
async function bootstrap() {
  await Promise.all([refreshState(), refreshSessions(), refreshModels(), refreshCommands()]);
  void refreshUpdaterStatusQuiet();
  setTimeout(() => { void refreshUpdaterStatusQuiet(); }, 2500);
  await reloadCurrentMessages();
  await connectSse();
}

function applyBrand(brand) {
  if (!brand || typeof brand !== "object") return;
  state.brand = brand;
  const name = typeof brand.productName === "string" && brand.productName.trim() ? brand.productName.trim() : "LinCode";
  document.title = name;
  const wLogo = $("welcome-logo");
  if (wLogo) wLogo.replaceChildren(createLinCodeLogoSvg("lincode-logo-hero", name));
  const wWordmark = $("welcome-brand-wordmark");
  if (wWordmark) {
    wWordmark.setAttribute("aria-label", name);
    wWordmark.replaceChildren(createLinCodeWordmarkSvg("lincode-wordmark-hero", name));
  }
  const dLogo = $("drawer-brand-logo");
  if (dLogo) dLogo.replaceChildren(createLinCodeLogoSvg("lincode-logo", name));
  const sWordmark = $("sidebar-brand-wordmark");
  if (sWordmark) {
    sWordmark.setAttribute("aria-label", name);
    sWordmark.replaceChildren(createLinCodeWordmarkSvg("lincode-wordmark-nav", name));
  }
  const tLogo = $("token-brand-logo");
  if (tLogo) tLogo.replaceChildren(createLinCodeLogoSvg("lincode-logo", name));
  const tokenHeading = document.querySelector("#token-gate .token-brand h2");
  if (tokenHeading) tokenHeading.textContent = name;
  const onboardingStrong = document.querySelector("#onboarding-banner .onboarding-text strong");
  if (onboardingStrong) onboardingStrong.textContent = `欢迎使用 ${name}`;
  if (typeof brand.tagline === "string" && brand.tagline.trim()) {
    const greeting = document.querySelector(".welcome-greeting");
    if (greeting) greeting.textContent = brand.tagline.trim();
  }
  if (Array.isArray(brand.welcomeChips) && brand.welcomeChips.length > 0) {
    const chipsBox = document.querySelector(".welcome-prompt-chips");
    if (chipsBox) {
      chipsBox.replaceChildren();
      for (const chip of brand.welcomeChips) {
        if (!chip || typeof chip.label !== "string" || typeof chip.prompt !== "string") continue;
        const btn = el("button", "prompt-chip", chip.label);
        btn.type = "button";
        btn.dataset.draft = chip.prompt;
        btn.addEventListener("click", () => {
          const input = $("chat-input");
          if (input) {
            input.value = chip.prompt;
            input.dispatchEvent(new Event("input"));
            input.focus();
          }
        });
        chipsBox.append(btn);
      }
    }
  }
}

applyBrand({ productName: "LinCode" });

initTheme();
bindEvents();
syncViewMode();
renderHeaderAndMeta();

// 启动时优先从免鉴权 /api/health 拉取运行时真实版本号与品牌信息，避免未鉴权阶段显示过期内容
fetch("/api/health")
  .then((r) => (r.ok ? r.json() : null))
  .then((data) => {
    if (data && data.brand && typeof data.brand === "object") {
      applyBrand(data.brand);
    }
    if (data && typeof data.version === "string" && data.version && !state.version) {
      state.version = data.version;
      renderHeaderAndMeta();
    }
  })
  .catch(() => {});

function startWithCurrentToken() {
  bootstrap().catch((err) => {
    if (err.status === 401) {
      clearToken();
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
    } else {
      setStatusMsg(`初始化失败: ${err.message}`);
    }
  });
}

if (!getToken()) {
  const desktopWebView = window.chrome?.webview;
  if (desktopWebView) {
    // 桌面宿主模式：通过 WebView2 受控消息通道接收令牌，令牌不经由 URL 或日志传递
    let authReceived = false;
    const fallbackTimer = setTimeout(() => {
      if (!authReceived && !getToken()) {
        $("token-gate").classList.remove("hidden");
        $("token-error").textContent = "桌面宿主自动认证超时，请重启窗口或手动输入令牌。";
      }
    }, 5000);
    const onDesktopMessage = (ev) => {
      const msg = ev?.data;
      if (msg && typeof msg === "object" && msg.type === "lincode:desktop-auth" && typeof msg.token === "string" && msg.token.trim()) {
        authReceived = true;
        clearTimeout(fallbackTimer);
        desktopWebView.removeEventListener("message", onDesktopMessage);
        setToken(msg.token);
        $("token-gate").classList.add("hidden");
        startWithCurrentToken();
      }
    };
    desktopWebView.addEventListener("message", onDesktopMessage);
    desktopWebView.postMessage({ type: "lincode:desktop-ready" });
  } else {
    $("token-gate").classList.remove("hidden");
  }
} else {
  startWithCurrentToken();
}
