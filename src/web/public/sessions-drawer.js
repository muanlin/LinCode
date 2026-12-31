/**
 * LinCode Web UI - 左侧会话抽屉、归档、工作区切换与上下文菜单 (sessions-drawer.js)
 */

import { formatExactTimestamp, formatRelativeTime, sortSessionsByTime } from "./formatters.js";
import { $, el, makeSvgPaths, showToast } from "./markdown.js";
import { openModal } from "./modal-engine.js";
import { downloadExport, openSessionsModal } from "./modals.js";
import { getActiveSettingsTab, renderSettingsPanel } from "./settings-panel.js";
import { api, post, state } from "./state.js";
import { loadHistoryIntoEntries, renderTranscript, scrollTimelineToBottom } from "./transcript.js";

const hooks = {
  onRefreshSessions: async () => {},
  onRefreshState: async () => {},
  onReloadCurrentMessages: async () => {},
  onSaveCurrentSessionSnapshot: () => {},
  onRestoreSessionDraft: () => {},
  onSelectSession: () => {},
  onSwitchSession: async () => {},
  onSetRunning: () => {},
  onSyncViewMode: () => {},
  isPluginsViewOpen: () => false,
  setPluginsViewOpen: (_open) => {},
  onClosePluginsPage: () => {},
  bumpSessionSwitchSeq: () => 0,
  getSessionSwitchSeq: () => 0,
  isSwitchingSession: () => false,
  setSwitchingSession: (_val) => {}
};

export function configureSessionsDrawer(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

export function closeContextMenu() {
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

export function readSavedWorkspaces() {
  try {
    const raw = localStorage.getItem(SAVED_WORKSPACES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((p) => typeof p === "string" && p.trim() !== "") : [];
  } catch {
    return [];
  }
}

export function recordCurrentWorkspace(cwd) {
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

export function workspaceBasename(p) {
  return String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

export function requestSwitchWorkspace(targetPath) {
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

export function renderSavedWorkspacesList() {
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

export function openWorkspaceMenu(anchorEl) {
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

export const ARCHIVED_SESSIONS_KEY = "lincode-archived-sessions";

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

export function getArchivedSessionSet() {
  const map = readArchiveMap();
  const list = map[getArchiveScopeKey()];
  return new Set(Array.isArray(list) ? list : []);
}

export function saveArchivedSessionSet(set) {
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
      await hooks.onSwitchSession(remaining.sessionId);
    } else {
      await createNewTaskSession();
    }
  }

  showToast("已归档会话", "ok", {
    label: "撤销",
    onClick: () => unarchiveSessionById(sessionId)
  });
}

export function unarchiveSessionById(sessionId) {
  const set = getArchivedSessionSet();
  if (!set.delete(sessionId)) return;
  saveArchivedSessionSet(set);
  renderSessionDrawer();
  if (!$("settings-modal")?.classList.contains("hidden") && getActiveSettingsTab() === "archived") {
    renderSettingsPanel("archived");
  }
  showToast("已取消归档");
}

export async function deleteSessionById(sessionId) {
  try {
    await api(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
    const set = getArchivedSessionSet();
    if (set.delete(sessionId)) {
      saveArchivedSessionSet(set);
    }
    showToast("已彻底删除会话");
    await hooks.onRefreshSessions();
    await hooks.onReloadCurrentMessages();
    if (!$("settings-modal")?.classList.contains("hidden") && getActiveSettingsTab() === "archived") {
      renderSettingsPanel("archived");
    }
  } catch (err) {
    showToast(err?.message || "删除会话失败", "error");
  }
}

export async function createNewTaskSession() {
  hooks.setPluginsViewOpen(false);
  const reqSeq = hooks.bumpSessionSwitchSeq();
  hooks.setSwitchingSession(true);
  try {
    hooks.onSaveCurrentSessionSnapshot();
    const res = await post("/api/sessions", {});
    if (reqSeq !== hooks.getSessionSwitchSeq()) return;
    hooks.onSaveCurrentSessionSnapshot();
    hooks.onSelectSession(res.sessionId);
    loadHistoryIntoEntries([]);
    hooks.onRestoreSessionDraft(res.sessionId);
    hooks.onSetRunning(false);
    await hooks.onRefreshSessions();
    if (reqSeq !== hooks.getSessionSwitchSeq()) return;
    await hooks.onRefreshState();
    hooks.onSyncViewMode();
    if (window.innerWidth < 900) toggleDrawer(false);
    $("chat-input")?.focus();
  } catch (err) {
    showToast(`新建任务失败: ${err?.message || err}`, "error");
  } finally {
    if (reqSeq === hooks.getSessionSwitchSeq()) {
      hooks.setSwitchingSession(false);
    }
  }
}

export function openSessionContextMenu(anchorOrPoint, session) {
  openContextMenu(anchorOrPoint, [
    {
      label: "分叉会话",
      iconPaths: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M18 9a9 9 0 0 1-9 9"],
      onClick: async () => {
        try {
          if (!session.active) await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/switch`);
          await post(`/api/sessions/${encodeURIComponent(session.sessionId)}/fork`, {});
          showToast("已分叉新会话");
          await hooks.onRefreshSessions();
          await hooks.onReloadCurrentMessages();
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

export function openProjectContextMenu(anchorEl) {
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

export function renderSessionDrawer() {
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
      `session-item${isCurrent && !hooks.isPluginsViewOpen() ? " active" : ""}${isCurrent && hooks.isPluginsViewOpen() ? " is-current" : ""}`
    );
    const title = (s.preview && s.preview.trim()) ? s.preview.trim() : `会话 ${s.sessionId.slice(0, 8)}`;
    const relTime = formatRelativeTime(s.updatedAt);
    const exactTime = formatExactTimestamp(s.updatedAt);
    li.title = exactTime ? `${title}\n更新于 ${exactTime}` : title;
    li.append(el("div", "session-item-title", title));
    if (isSessionPending) {
      li.append(el("span", "session-pending-badge", "待确认"));
    } else if (isSessionRunning) {
      const spin = el("span", "session-spinner");
      spin.title = "执行中";
      spin.setAttribute("aria-label", "执行中");
      li.append(spin);
    } else if (relTime) {
      li.append(el("span", "session-item-time", relTime));
    }
    li.addEventListener("click", () => {
      closeContextMenu();
      if (window.innerWidth < 900) toggleDrawer(false);
      if (s.sessionId === state.sessionId) {
        hooks.onClosePluginsPage();
        return;
      }
      hooks.setPluginsViewOpen(false);
      void hooks.onSwitchSession(s.sessionId);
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

export function toggleDrawer(force) {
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
