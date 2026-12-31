/**
 * LinCode Web 工作台主编排入口（原生 ESM 零依赖）。
 *
 * 安全约束：所有模型输出、工具参数、文件路径与 Diff 一律通过
 * textContent / createElement 渲染，严禁对不可信内容拼接 innerHTML。
 */

import {
  applyAutocompleteSelection,
  autoResizeInput,
  closeContextPopup,
  closeSlashPopup,
  configureComposer,
  handleSelectedFiles,
  isContextPopupOpen,
  parseSlashUsageArgs,
  renderContextRing,
  renderPermPopup,
  renderSlashPopup,
  sendCurrentInput,
  toggleContextPopup,
  togglePermPopup,
  updateSlashPopupFromInput
} from "./composer.js";
import {
  PERMISSION_OPTIONS,
  computeContextUsagePercent,
  formatModelDisplayName,
  formatThinkingLabel,
  resolveEffectiveThinkingLevel
} from "./formatters.js";
import {
  $,
  copyText,
  createLinCodeLogoSvg,
  createLinCodeWordmarkSvg,
  el,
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
  openAgentsModal,
  openApiKeyModal,
  openCommandLinesModal,
  openDiffModal,
  openDiscoverModal,
  openDoctorModal,
  openHelpModal,
  openKeysModal,
  openModelsModal,
  openProviderEditorModal,
  openSessionsModal,
  openToolsModal
} from "./modals.js";
import {
  closeModelPopup,
  configureModelPopup,
  getModelPopupMode,
  handleModelButtonClick,
  renderModelPopup,
  selectModelAndThinking,
  toggleModelPopup
} from "./model-popup.js";
import {
  closePluginsPage,
  configurePluginsPage,
  getPluginsActiveTab,
  isPluginsViewOpen,
  openAddPluginGuideModal,
  openPluginsPage,
  renderPluginsPage,
  setPluginsActiveTab,
  setPluginsViewOpen,
  updatePluginsBackButton
} from "./plugins-page.js";
import { configurePromptDock, handlePromptDockKey, initQuestionDraft, renderPromptDock } from "./prompt-dock.js";
import {
  ARCHIVED_SESSIONS_KEY,
  closeContextMenu,
  configureSessionsDrawer,
  createNewTaskSession,
  deleteSessionById,
  getArchivedSessionSet,
  openProjectContextMenu,
  openSessionContextMenu,
  openWorkspaceMenu,
  readSavedWorkspaces,
  recordCurrentWorkspace,
  renderSavedWorkspacesList,
  renderSessionDrawer,
  requestSwitchWorkspace,
  saveArchivedSessionSet,
  toggleDrawer,
  unarchiveSessionById,
  workspaceBasename
} from "./sessions-drawer.js";
import {
  closeSettingsModal,
  configureSettingsPanel,
  getActiveSettingsTab,
  openSettingsModal,
  renderSettingsPanel
} from "./settings-panel.js";
import {
  configureSidebarReview,
  initRightSidebar,
  initSidebarResizers,
  renderOverviewTelemetry,
  renderSidebar,
  setRightSidebarCollapsed,
  switchReviewTab,
  updateAgentClocks
} from "./sidebar-review.js";
import { configureSseClient, connectSse } from "./sse-client.js";
import { api, clearToken, getToken, hasActiveDock, post, setToken, state } from "./state.js";
import {
  configureTranscript,
  isProgrammaticScroll,
  loadHistoryIntoEntries,
  renderTranscript,
  scrollTimelineToBottom,
  syncTurnScrubberActive,
  toggleAllToolGroups,
  toggleAllToolOutputs,
  updateJumpLatestPill,
  updateLiveProcessTimers
} from "./transcript.js";
import {
  checkForUpdatesQuietOnStartup,
  configureUpdaterClient,
  ensureUpdaterPollingIfRunning,
  openUpdateModal,
  refreshUpdaterStatusQuiet,
  runUpdaterCheck,
  skipCurrentUpdateVersion,
  startUpdaterFrameworkUpdate,
  startUpdaterFullUpdate
} from "./updater-client.js";

configurePromptDock({ onSyncViewMode: syncViewMode });
configureTranscript({ onSyncViewMode: syncViewMode, onRenderSidebar: renderSidebar });
configureModals({
  onRefreshModels: refreshModels,
  onRefreshSessions: refreshSessions,
  onRefreshPlugins: refreshPlugins,
  onReloadCurrentMessages: reloadCurrentMessages,
  onSwitchSession: switchSession,
  onCreateSession: createNewTaskSession,
  onRenderSidebar: renderSidebar
});
configureUpdaterClient({
  onUpdateIndicator: renderSidebarUpdateButton,
  onOpenSettingsAbout: () => openSettingsModal("about"),
  onOpenCommandLinesModal: openCommandLinesModal
});
configureSidebarReview({
  onRenderContextRing: renderContextRing
});
configurePluginsPage({
  onRefreshPlugins: refreshPlugins,
  onRefreshState: refreshState,
  onSyncViewMode: syncViewMode,
  onClosePopups: () => {
    closeModelPopup();
    togglePermPopup(false);
    closeContextMenu();
  },
  onRenderSessionDrawer: renderSessionDrawer
});
configureModelPopup({
  onRefreshModels: refreshModels,
  onRefreshState: refreshState,
  onRenderHeaderAndMeta: renderHeaderAndMeta,
  onCloseOtherPopups: () => {
    togglePermPopup(false);
    closeContextPopup();
    closeSlashPopup();
    closeContextMenu();
  }
});
configureSessionsDrawer({
  onRefreshSessions: refreshSessions,
  onRefreshState: refreshState,
  onReloadCurrentMessages: reloadCurrentMessages,
  onSaveCurrentSessionSnapshot: saveCurrentSessionSnapshot,
  onRestoreSessionDraft: restoreSessionDraft,
  onSelectSession: selectSession,
  onSwitchSession: switchSession,
  onSetRunning: setRunning,
  onSyncViewMode: syncViewMode,
  isPluginsViewOpen,
  setPluginsViewOpen,
  onClosePluginsPage: closePluginsPage,
  bumpSessionSwitchSeq: () => { sessionSwitchSeq += 1; return sessionSwitchSeq; },
  getSessionSwitchSeq: () => sessionSwitchSeq,
  isSwitchingSession: () => switchingSession,
  setSwitchingSession: (val) => { switchingSession = Boolean(val); }
});
configureComposer({
  onRefreshSessions: refreshSessions,
  onRefreshState: refreshState,
  onReloadCurrentMessages: reloadCurrentMessages,
  onRenderHeaderAndMeta: renderHeaderAndMeta,
  onRenderSidebar: renderSidebar,
  onSetPermissionMode: setPermissionMode,
  onSetRunning: setRunning,
  onSetRuntimeMode: setRuntimeMode,
  onSetWelcomeNotice: setWelcomeNotice,
  onCloseModelPopup: closeModelPopup,
  onCloseContextMenu: closeContextMenu,
  onOpenPluginsPage: openPluginsPage,
  onCreateNewTaskSession: createNewTaskSession,
  onConnectSse: connectSse
});
configureSseClient({
  onRefreshModels: refreshModels,
  onRefreshPlugins: refreshPlugins,
  onRefreshSessions: refreshSessions,
  onRefreshState: refreshState,
  onRenderHeaderAndMeta: renderHeaderAndMeta,
  onRenderSidebar: renderSidebar,
  onRenderOverviewTelemetry: renderOverviewTelemetry,
  onRenderSessionDrawer: renderSessionDrawer,
  onRenderModelPopupIfOpen: () => {
    if (getModelPopupMode() === "models") renderModelPopup();
  },
  onSetConnection: setConnection,
  onSetRunning: setRunning,
  onSetWelcomeNotice: setWelcomeNotice,
  onSyncDesktopRunningState: syncDesktopRunningState,
  onSyncPendingDock: syncPendingDockForCurrentSession,
  onSyncViewMode: syncViewMode,
  isSwitchingSession: () => switchingSession
});

function renderSidebarUpdateButton() {
  const wrap = $("sidebar-update-wrap");
  const btn = $("sidebar-update-btn");
  const label = $("sidebar-update-label");
  const ver = $("sidebar-update-version");
  if (!btn) return;
  const avail = state.updaterAvailable;
  const job = state.updaterStatus?.job;
  const prod = state.updaterStatus?.product;
  const fw = state.updaterStatus?.framework;
  const isRunning = job?.status === "running" || job?.restarting === true;
  const hasUpdate = Boolean(avail?.hasUpdate || prod?.hasUpdate || fw?.hasUpdate);
  const latestVer =
    (prod?.hasUpdate && prod.latestVersion) ||
    (fw?.hasUpdate && fw.latestVersion) ||
    avail?.latestVersion ||
    "";
  wrap?.classList.toggle("hidden", !hasUpdate && !isRunning);
  btn.classList.toggle("is-updating", isRunning);
  if (label) {
    label.textContent = isRunning ? (job?.restarting ? "正在重启…" : "正在更新…") : "有新版本";
  }
  if (ver) {
    ver.textContent = latestVer ? `v${String(latestVer).replace(/^v/i, "")}` : "";
    ver.classList.toggle("hidden", !latestVer);
  }
  if (isRunning) {
    btn.title = job?.restarting ? "更新已完成，正在重启…" : `正在更新：${job?.phase || "处理中…"}`;
  } else if (hasUpdate) {
    btn.title = avail?.summary ? `${avail.summary}（点击查看更新说明）` : "发现新版本，点击查看更新说明";
  }
  if (!$("settings-modal")?.classList.contains("hidden") && getActiveSettingsTab() === "about") {
    renderSettingsPanel("about");
  }
}

function syncViewMode() {
  updatePluginsBackButton();
  if (isPluginsViewOpen()) {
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
  if (modeBtn) modeBtn.textContent = state.mode === "plan" ? "Plan" : "Build";

  const modelBtn = $("meta-model-btn");
  if (modelBtn) {
    const label = state.currentModel?.name ? formatModelDisplayName(state.currentModel.name) : "选择模型";
    const supported = state.currentModel?.supportedThinkingLevels ?? [];
    const nodes = [el("span", "composer-model-name", label)];
    if (supported.length > 0) {
      const effective = resolveEffectiveThinkingLevel(state.currentModel?.thinkingLevel, supported);
      const effortText = formatThinkingLabel(effective).text;
      nodes.push(el("span", "composer-thinking-label", effortText));
    }
    modelBtn.title = supported.length > 0 ? "点击调整思考强度，再次点击切换模型" : "点击切换模型";
    modelBtn.replaceChildren(...nodes);
  }

  const thinkingBtn = $("meta-thinking-btn");
  if (thinkingBtn) {
    const supported = state.currentModel?.supportedThinkingLevels ?? [];
    const effective = resolveEffectiveThinkingLevel(state.currentModel?.thinkingLevel, supported);
    thinkingBtn.textContent = effective ? formatThinkingLabel(effective).text : "中";
  }

  const permBtn = $("meta-perm-btn");
  if (permBtn) {
    const opt = PERMISSION_OPTIONS.find((o) => o.mode === state.permissionMode) ?? PERMISSION_OPTIONS[0];
    permBtn.className = `composer-ghost-btn perm-badge perm-${opt.mode}`;
    permBtn.title = `${opt.label}：${opt.description}`;
    permBtn.replaceChildren(el("span", "composer-perm-label", opt.shortLabel || opt.label));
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

  renderContextRing();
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
        ? "继续输入，@ 引用文件，/ 调出命令"
        : "输入任务，@ 引用文件，/ 调出命令";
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

function setConnection(online) {
  const pill = $("header-conn-pill");
  if (!pill) return;
  pill.classList.toggle("hidden", Boolean(online));
  pill.title = online ? "SSE 已连接" : "SSE 重连中…";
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
  clearInterval(state.pulseTimer);
  if (running) {
    state.turnStartMs = state.turnStartMs || Date.now();
    state.pulseTimer = setInterval(() => {
      updateLiveProcessTimers();
      updateAgentClocks();
      renderOverviewTelemetry();
    }, 500);
  }
  renderHeaderAndMeta();
  renderOverviewTelemetry();
  renderSessionDrawer();
  syncDesktopRunningState();
}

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
    expandedTurnProcesses: new Set(state.expandedTurnProcesses),
    expandedPlumbingGroups: new Set(state.expandedPlumbingGroups),
    expandedDetailBlocks: new Set(state.expandedDetailBlocks),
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
  state.expandedTurnProcesses = snap.expandedTurnProcesses instanceof Set ? new Set(snap.expandedTurnProcesses) : new Set();
  state.expandedPlumbingGroups = snap.expandedPlumbingGroups instanceof Set ? new Set(snap.expandedPlumbingGroups) : new Set();
  state.expandedDetailBlocks = snap.expandedDetailBlocks instanceof Set ? new Set(snap.expandedDetailBlocks) : new Set();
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
  state.toolMeta = data.toolMeta ?? {};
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
    if (typeof data.uiPrefs.rightSidebarWidth === "number" && data.uiPrefs.rightSidebarWidth >= 240 && data.uiPrefs.rightSidebarWidth <= 640) {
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
    setPluginsViewOpen(false);
    selectSession(res.sessionId);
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

configureSettingsPanel({
  $,
  closeContextMenu,
  closeModelPopup,
  togglePermPopup,
  applyThemePreference,
  applyDisplayPreferences,
  setRuntimeMode,
  setPermissionMode,
  permissionOptions: PERMISSION_OPTIONS,
  requestSwitchWorkspace,
  readSavedWorkspaces,
  workspaceBasename,
  renderSavedWorkspacesList,
  refreshModels,
  refreshState,
  refreshSessions,
  reloadCurrentMessages,
  openDiscoverModal,
  openProviderEditorModal,
  selectModelAndThinking,
  openConfigFilePath,
  getArchivedSessionSet,
  saveArchivedSessionSet,
  renderSessionDrawer,
  unarchiveSessionById,
  deleteSessionById,
  openPluginsPage,
  openHelpModal,
  openDoctorModal,
  openUpdateModal,
  runUpdaterCheck,
  startUpdaterFullUpdate,
  startUpdaterFrameworkUpdate,
  skipCurrentUpdateVersion,
  ensureUpdaterPollingIfRunning,
  closeModal
});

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
      setRightSidebarCollapsed(!document.body.classList.contains("collapse-right"));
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
    if (ev.key === "Escape" && isPluginsViewOpen() && $("settings-modal")?.classList.contains("hidden")) {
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
  let scrubberRaf = 0;
  timeline?.addEventListener("scroll", () => {
    if (!scrubberRaf) {
      scrubberRaf = requestAnimationFrame(() => {
        scrubberRaf = 0;
        syncTurnScrubberActive();
      });
    }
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
    void handleModelButtonClick();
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
    if (getModelPopupMode()) {
      const mPopup = $("model-popup");
      const mBtn = $("meta-model-btn");
      const tBtn = $("meta-thinking-btn");
      if (mPopup && !mPopup.contains(ev.target) && !mBtn?.contains(ev.target) && !tBtn?.contains(ev.target)) {
        closeModelPopup();
      }
    }
    if (isContextPopupOpen()) {
      const cPopup = $("context-popup");
      const cBtn = $("meta-context-btn");
      if (cPopup && !cPopup.contains(ev.target) && !cBtn?.contains(ev.target)) {
        closeContextPopup();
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
      closeContextPopup();
      closeSettingsModal();
    }
  });

  $("ov-review-btn")?.addEventListener("click", () => {
    setRightSidebarCollapsed(false);
    switchReviewTab("changes");
  });
  $("ov-plan-btn")?.addEventListener("click", () => {
    setRightSidebarCollapsed(false);
    switchReviewTab("tasks");
  });
  $("ov-agents-btn")?.addEventListener("click", () => {
    setRightSidebarCollapsed(false);
    switchReviewTab("agents");
  });
  $("onboarding-ws-btn")?.addEventListener("click", () => requestSwitchWorkspace(null));
  $("onboarding-model-btn")?.addEventListener("click", () => {
    void openSettingsModal("models", { expandProvider: "deepseek" });
  });
  $("welcome-workspace-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    openWorkspaceMenu(ev.currentTarget);
  });
  $("welcome-help-link")?.addEventListener("click", () => void openSettingsModal("help"));
  $("welcome-tools-link")?.addEventListener("click", () => void openToolsModal());
  $("header-title-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const cur = state.sessions.find((s) => s.sessionId === state.sessionId) || {
      sessionId: state.sessionId,
      preview: state.sessionTitle || "当前会话"
    };
    if (cur.sessionId) openSessionContextMenu(ev.currentTarget, cur);
  });
  $("meta-context-btn")?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    toggleContextPopup();
  });
  $("toggle-groups-btn")?.addEventListener("click", toggleAllToolGroups);
  $("open-diff-modal-btn")?.addEventListener("click", () => {
    const activeTab = $("right-sidebar")?.getAttribute("data-active-tab");
    if (document.body.classList.contains("collapse-right") || activeTab !== "changes") {
      setRightSidebarCollapsed(false);
      switchReviewTab("changes");
    } else {
      openDiffModal(state.selectedFileIndex);
    }
  });
  $("toggle-sidebar-btn")?.addEventListener("click", () => {
    setRightSidebarCollapsed(!document.body.classList.contains("collapse-right"));
  });
  $("sb-diff-expand")?.addEventListener("click", () => openDiffModal(state.selectedFileIndex));
  $("sb-agents-modal-btn")?.addEventListener("click", () => void openAgentsModal());

  $("open-drawer-btn")?.addEventListener("click", () => toggleDrawer());
  $("welcome-sidebar-btn")?.addEventListener("click", () => toggleDrawer(true));
  $("close-drawer-btn")?.addEventListener("click", () => toggleDrawer(false));
  initSidebarResizers();
  initRightSidebar();
  $("drawer-backdrop")?.addEventListener("click", () => toggleDrawer(false));
  $("nav-plugins-btn")?.addEventListener("click", () => {
    if (window.innerWidth < 900) toggleDrawer(false);
    if (isPluginsViewOpen()) {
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
    setPluginsActiveTab(tab);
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

async function bootstrap() {
  await Promise.all([refreshState(), refreshSessions(), refreshModels(), refreshCommands()]);
  void refreshUpdaterStatusQuiet();
  setTimeout(() => { void checkForUpdatesQuietOnStartup(); }, 1200);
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
  if (tokenHeading) tokenHeading.replaceChildren(createLinCodeWordmarkSvg("lincode-wordmark-nav", name));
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
