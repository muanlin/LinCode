/**
 * LinCode Web UI - 更新器客户端状态机与动作 (updater-client.js)
 * 负责轮询、SSE 更新事件、版本检测、触发更新与跳过版本，
 * 供 app.js、settings-panel.js、composer.js 与 sse-client.js 共享。
 */

import { $, showToast } from "./markdown.js";
import { api, post, state } from "./state.js";

const UPDATER_STATUS_RE = /\/api\/plugins\/[^/]+-updater\/status$/;
const SKIPPED_UPDATE_VERSION_KEY = "lincode-skipped-update-version";

let autoPromptedVersion = "";

const hooks = {
  onUpdateIndicator: () => {},
  onOpenSettingsAbout: async () => {},
  onOpenCommandLinesModal: () => {}
};

export function configureUpdaterClient(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") {
      hooks[key] = config[key];
    }
  }
}

export function resolveUpdaterApiBase() {
  const sections = Array.isArray(state.settingsSections) ? state.settingsSections : [];
  const match = sections.find(
    (s) => s && typeof s.statusApiPath === "string" && UPDATER_STATUS_RE.test(s.statusApiPath)
  );
  if (!match || typeof match.statusApiPath !== "string") return null;
  const base = match.statusApiPath.replace(/\/status$/, "");
  return {
    statusUrl: `${base}/status`,
    checkUrl: `${base}/check`,
    relyUrl: `${base}/update-rely`,
    fullUrl: `${base}/update-full`
  };
}

export function resolveUpdaterStatusUrl() {
  return resolveUpdaterApiBase()?.statusUrl ?? null;
}

function stopUpdaterPolling() {
  if (state.updaterPollTimer) {
    clearInterval(state.updaterPollTimer);
    state.updaterPollTimer = null;
  }
}

function startUpdaterPolling() {
  if (state.updaterPollTimer) return;
  state.updaterPollTimer = setInterval(() => {
    void refreshUpdaterStatusQuiet().then(() => {
      const status = state.updaterStatus?.job?.status;
      if (status !== "running" && !state.updaterStatus?.job?.restarting) {
        stopUpdaterPolling();
      }
    });
  }, 600);
}

export function ensureUpdaterPollingIfRunning() {
  const job = state.updaterStatus?.job;
  if (job?.status === "running" || job?.restarting) {
    startUpdaterPolling();
  }
}

function getSkippedUpdateVersion() {
  try {
    return localStorage.getItem(SKIPPED_UPDATE_VERSION_KEY) || "";
  } catch {
    return "";
  }
}

function setSkippedUpdateVersion(ver) {
  try {
    if (ver) localStorage.setItem(SKIPPED_UPDATE_VERSION_KEY, ver);
    else localStorage.removeItem(SKIPPED_UPDATE_VERSION_KEY);
  } catch {
    /* ignore storage error */
  }
}

function resolvePrimaryUpdateVersion(data) {
  const prod = data?.product && typeof data.product === "object" ? data.product : null;
  const fw = data?.framework && typeof data.framework === "object" ? data.framework : null;
  const avail = data?.available && typeof data.available === "object" ? data.available : null;
  if (prod?.hasUpdate && prod.latestVersion) return String(prod.latestVersion);
  if (fw?.hasUpdate && fw.latestVersion) return String(fw.latestVersion);
  if (avail?.hasUpdate && avail.latestVersion) return String(avail.latestVersion);
  return "";
}

function applyUpdaterState(data) {
  if (!data || typeof data !== "object") return;
  state.updaterStatus = data;
  const avail = data.available && typeof data.available === "object" ? data.available : null;
  if (avail) {
    state.updaterAvailable = {
      hasUpdate: Boolean(avail.hasUpdate),
      primaryKind: avail.primaryKind ?? null,
      summary: typeof avail.summary === "string" ? avail.summary : "",
      ...(typeof avail.latestVersion === "string" ? { latestVersion: avail.latestVersion } : {}),
      ...(typeof avail.publishedAt === "string" ? { publishedAt: avail.publishedAt } : {})
    };
  }
  hooks.onUpdateIndicator();
}

export async function refreshUpdaterStatusQuiet() {
  const urls = resolveUpdaterApiBase();
  if (!urls) return null;
  try {
    const data = await api(urls.statusUrl);
    applyUpdaterState(data);
    return data;
  } catch {
    return null;
  }
}

export async function checkForUpdatesQuietOnStartup() {
  const urls = resolveUpdaterApiBase();
  if (!urls) return null;
  try {
    const res = await post(urls.checkUrl, { forceCheck: false });
    if (res?.state) applyUpdaterState(res.state);
    const targetVer = resolvePrimaryUpdateVersion(state.updaterStatus);
    const settingsOpen = !$("settings-modal")?.classList.contains("hidden");
    if (
      targetVer &&
      targetVer !== getSkippedUpdateVersion() &&
      targetVer !== autoPromptedVersion &&
      !state.modal &&
      !settingsOpen &&
      !state.isRunning
    ) {
      autoPromptedVersion = targetVer;
      void openUpdateModal("prompt");
    }
    return res;
  } catch {
    return null;
  }
}

export function handleUpdaterSseEvent(eventName, payload) {
  if (!payload || typeof payload !== "object") return;
  if (eventName === "updater:available") {
    const summary =
      payload.available && typeof payload.available.summary === "string"
        ? payload.available.summary
        : `发现新版本 v${payload.latestVersion || ""}`;
    state.updaterAvailable = {
      hasUpdate: true,
      primaryKind: payload.targetKind ?? (payload.installMode === "framework" ? "rely" : "full"),
      summary,
      latestVersion: payload.latestVersion
    };
    hooks.onUpdateIndicator();
    void refreshUpdaterStatusQuiet();
    return;
  }
  if (eventName === "updater:progress") {
    const prev = state.updaterStatus && typeof state.updaterStatus === "object" ? state.updaterStatus : {};
    const prevJob = prev.job && typeof prev.job === "object" ? prev.job : {};
    const nextJob = {
      ...prevJob,
      ...payload,
      ...(Array.isArray(payload.steps) ? { steps: payload.steps } : {})
    };
    state.updaterStatus = { ...prev, job: nextJob };
    hooks.onUpdateIndicator();
    if (nextJob.status === "running" || nextJob.restarting) {
      startUpdaterPolling();
    } else {
      stopUpdaterPolling();
      if (nextJob.status === "idle") {
        void refreshUpdaterStatusQuiet();
      }
    }
    return;
  }
  if (eventName === "updater:updated") {
    const prev = state.updaterStatus && typeof state.updaterStatus === "object" ? state.updaterStatus : {};
    const prevJob = prev.job && typeof prev.job === "object" ? prev.job : {};
    state.updaterStatus = {
      ...prev,
      job: {
        ...prevJob,
        status: "done",
        restarting: true,
        restartMessage: "更新已完成，正在重启并等待自动重连…"
      }
    };
    hooks.onUpdateIndicator();
  }
}

export async function runUpdaterCheck() {
  const urls = resolveUpdaterApiBase();
  if (!urls) return null;
  state.updaterChecking = true;
  hooks.onUpdateIndicator();
  try {
    const res = await post(urls.checkUrl, { forceCheck: true });
    if (res?.state) applyUpdaterState(res.state);
    if (res?.message) showToast(res.message, res.ok === false ? "error" : "info");
    return res;
  } catch (err) {
    showToast(`检查更新失败: ${err?.message || err}`, "error");
    return null;
  } finally {
    state.updaterChecking = false;
    hooks.onUpdateIndicator();
  }
}

export function skipCurrentUpdateVersion() {
  const targetVer = resolvePrimaryUpdateVersion(state.updaterStatus);
  if (!targetVer) return;
  setSkippedUpdateVersion(targetVer);
  showToast(`已跳过 v${targetVer} 的自动提醒`, "ok");
}

async function startUpdateAction(url, fallbackPhase) {
  const prev = state.updaterStatus && typeof state.updaterStatus === "object" ? state.updaterStatus : {};
  const prevJob = prev.job && typeof prev.job === "object" ? prev.job : {};
  if (prevJob.status !== "running") {
    state.updaterStatus = {
      ...prev,
      job: {
        ...prevJob,
        status: "running",
        phase: fallbackPhase,
        percent: 5
      }
    };
    hooks.onUpdateIndicator();
    startUpdaterPolling();
  }
  try {
    const res = await post(url, {});
    if (res?.state) applyUpdaterState(res.state);
    const job = state.updaterStatus?.job;
    if (job?.status === "running" || job?.restarting) {
      startUpdaterPolling();
    } else {
      stopUpdaterPolling();
    }
  } catch (err) {
    const cur = state.updaterStatus && typeof state.updaterStatus === "object" ? state.updaterStatus : {};
    const curJob = cur.job && typeof cur.job === "object" ? cur.job : {};
    state.updaterStatus = {
      ...cur,
      job: {
        ...curJob,
        status: "error",
        phase: err?.message || "更新失败",
        error: err?.message || "更新失败"
      }
    };
    stopUpdaterPolling();
    hooks.onUpdateIndicator();
    showToast(`启动更新失败: ${err?.message || err}`, "error");
  }
}

export async function startUpdaterFullUpdate() {
  const urls = resolveUpdaterApiBase();
  if (!urls) return;
  await startUpdateAction(urls.fullUrl, "正在启动更新任务…");
}

export async function startUpdaterFrameworkUpdate() {
  const urls = resolveUpdaterApiBase();
  if (!urls) return;
  await startUpdateAction(urls.relyUrl, "正在启动框架更新…");
}

export async function openUpdateModal(subcommand = "check", pushHistory = false) {
  const urls = resolveUpdaterApiBase();
  if (!urls) {
    const line = subcommand ? `/update ${subcommand}` : "/update";
    return hooks.onOpenCommandLinesModal(line, `检查与框架更新 (${line})`, `当前版本: v${state.version || "unknown"}`, pushHistory);
  }

  const normalized = String(subcommand || "check").trim().toLowerCase();
  await hooks.onOpenSettingsAbout();

  if (!state.updaterStatus || (normalized !== "prompt" && normalized !== "status")) {
    await refreshUpdaterStatusQuiet();
  }
  ensureUpdaterPollingIfRunning();

  if (normalized === "prompt" || normalized === "status") {
    return;
  }
  if (normalized === "rely") {
    await startUpdaterFrameworkUpdate();
    return;
  }
  if (normalized === "apply") {
    await startUpdaterFullUpdate();
    return;
  }
  if (normalized === "check") {
    await runUpdaterCheck();
  }
}
