/**
 * LinCode Web UI 运行态容器、Token 管理与 REST 请求封装
 */

export const TOKEN_KEY = "lincode-web-token";

export function readHashToken() {
  const match = /[#&]token=([^&#]+)/.exec(location.hash);
  if (match) {
    const decoded = decodeURIComponent(match[1]);
    sessionStorage.setItem(TOKEN_KEY, decoded);
    history.replaceState(null, "", "/");
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? "";
}

let activeToken = readHashToken();

export function getToken() {
  if (!activeToken) {
    activeToken = sessionStorage.getItem(TOKEN_KEY) ?? "";
  }
  return activeToken;
}

export function setToken(value) {
  activeToken = typeof value === "string" ? value.trim() : "";
  if (activeToken) {
    sessionStorage.setItem(TOKEN_KEY, activeToken);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

export function clearToken() {
  setToken("");
}

export async function api(path, options = {}) {
  const currentToken = getToken();
  const res = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${currentToken}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers ?? {})
    }
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 空响应体 */
  }
  if (!res.ok) {
    const message = data && typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function post(path, body) {
  return api(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
}

export async function downloadWorkspaceFile(relPath, suggestedName) {
  const currentToken = getToken();
  const res = await fetch(`/api/files/download?path=${encodeURIComponent(relPath)}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${currentToken}` }
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const data = await res.json();
      if (data && typeof data.error === "string") msg = data.error;
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = suggestedName || relPath.split(/[\\/]/).pop() || "download";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const state = {
  version: "",
  cwd: "",
  sessionId: "",
  sessionTitle: "",
  mode: "build",
  permissionMode: "ask",
  isRunning: false,
  turnStartMs: 0,
  lastTokens: 0,
  maxContextTokens: 128000,
  toolNames: [],
  toolMeta: {},
  models: [],
  currentModel: null,
  modelProviders: [],
  activeProvider: null,
  configFiles: { modelsPath: null, credentialsPath: null },
  sessions: [],
  sessionsLoaded: false,
  runningSessionIds: new Set(),
  pendingApprovalSessionIds: new Set(),
  pendingQuestionSessionIds: new Set(),
  allPendingApprovals: [],
  allPendingQuestions: [],
  sessionCache: new Map(),
  taskPlan: { steps: [], updatedAt: "" },
  fileDiffs: [],
  selectedFileIndex: 0,
  subagents: [],
  subagentBudget: null,
  plugins: [],
  pluginTools: [],
  pluginCatalog: null,
  panels: [],
  serverCommands: [],
  entries: [],
  collapsedToolGroups: new Set(),
  expandedToolGroups: new Set(),
  expandedTurnProcesses: new Set(),
  expandedPlumbingGroups: new Set(),
  expandedDetailBlocks: new Set(),
  userScrolledUp: false,
  pendingApprovals: [],
  pendingQuestions: [],
  questionDraft: null,
  dockSelectedIdx: 0,
  approvalTicker: null,
  approvalDeadline: 0,
  slashOpen: false,
  slashItems: [],
  slashSelectedIdx: 0,
  popupKind: "slash",
  mentionRange: null,
  mentionFetchTimer: null,
  permOpen: false,
  permSelectedIdx: 0,
  modal: null,
  modalStack: [],
  modalSelectedIdx: 0,
  modalSearch: "",
  eventSource: null,
  sseConnected: false,
  optimisticTurnPending: false,
  reconnectTimer: null,
  pulseTimer: null,
  pulseFrame: 0,
  renderRaf: 0,
  imeComposing: false,
  inputHistory: [],
  inputHistoryIdx: -1,
  updaterStatus: null,
  updaterAvailable: null,
  updaterPollTimer: null,
  updaterChecking: false
};

export function hasActiveDock() {
  return state.pendingApprovals.length > 0 || state.pendingQuestions.length > 0;
}
