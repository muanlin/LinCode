/**
 * LinCode Web UI 运行态容器、Token 管理与 REST 请求封装
 */

const TOKEN_KEY = "lincode-web-token";

export function readHashToken() {
  const match = /[#&]token=([A-Za-z0-9]+)/.exec(location.hash);
  if (match) {
    sessionStorage.setItem(TOKEN_KEY, match[1]);
    history.replaceState(null, "", "/");
  }
  return sessionStorage.getItem(TOKEN_KEY) ?? "";
}

const token = readHashToken();

export async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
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

export const state = {
  version: "1.2.18",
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
  models: [],
  currentModel: null,
  sessions: [],
  taskPlan: { steps: [], updatedAt: "" },
  fileDiffs: [],
  selectedFileIndex: 0,
  subagents: [],
  subagentBudget: null,
  plugins: [],
  serverCommands: [],
  entries: [],
  collapsedToolGroups: new Set(),
  expandedToolGroups: new Set(),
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
  reconnectTimer: null,
  pulseTimer: null,
  pulseFrame: 0,
  renderRaf: 0,
  imeComposing: false,
  inputHistory: [],
  inputHistoryIdx: -1
};

export function hasActiveDock() {
  return state.pendingApprovals.length > 0 || state.pendingQuestions.length > 0;
}
