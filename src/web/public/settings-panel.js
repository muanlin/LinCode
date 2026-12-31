/**
 * LinCode Desktop Embedded UI - 设置弹窗模块 (settings-panel.js)
 * 从 app.js 独立拆出，以共享构建原语消除重复 DOM 样板（严禁 .innerHTML =）。
 */

import { formatModelDisplayName, formatRelativeTime, resolveUpdateProgressView } from "./formatters.js";
import { createLinCodeLogoSvg, createLinCodeWordmarkSvg, el, renderSafeMarkdown, showToast } from "./markdown.js";
import { api, post, state } from "./state.js";
import { renderMaintenanceTab } from "./settings-maintenance.js";
import { resolveUpdaterStatusUrl } from "./updater-client.js";
const UPDATER_STATUS_RE = /\/api\/plugins\/[^/]+-updater\/status$/;

const THEME_STORAGE_KEY = "lincode-theme";
const FONT_SIZE_KEY = "lincode-font-size";
const REDUCE_MOTION_KEY = "lincode-reduce-motion";
const SAVED_WORKSPACES_KEY = "lincode-saved-workspaces";

let activeTab = "general";
let expandedProviderId = null;
let archivedDeleteAllConfirming = false;
let aboutLoading = false;

const hooks = {
  $: (id) => document.getElementById(id),
  closeContextMenu: () => {},
  closeModelPopup: () => {},
  togglePermPopup: () => {},
  applyThemePreference: () => {},
  applyDisplayPreferences: () => {},
  setRuntimeMode: async () => {},
  setPermissionMode: async () => {},
  permissionOptions: [],
  requestSwitchWorkspace: () => {},
  readSavedWorkspaces: () => [],
  workspaceBasename: (p) => p,
  renderSavedWorkspacesList: () => {},
  refreshModels: async () => {},
  refreshState: async () => {},
  refreshSessions: async () => {},
  reloadCurrentMessages: async () => {},
  openDiscoverModal: async () => {},
  openProviderEditorModal: () => {},
  selectModelAndThinking: async () => {},
  openConfigFilePath: () => {},
  getArchivedSessionSet: () => new Set(),
  saveArchivedSessionSet: () => {},
  renderSessionDrawer: () => {},
  unarchiveSessionById: () => {},
  deleteSessionById: async () => {},
  openPluginsPage: async () => {},
  openHelpModal: () => {},
  openDoctorModal: async () => {},
  openUpdateModal: async () => {},
  runUpdaterCheck: async () => {},
  startUpdaterFullUpdate: async () => {},
  startUpdaterFrameworkUpdate: async () => {},
  skipCurrentUpdateVersion: () => {},
  ensureUpdaterPollingIfRunning: () => {},
  closeModal: () => {}
};

export function configureSettingsPanel(cfg = {}) {
  for (const k of Object.keys(hooks)) {
    if (cfg[k] !== undefined) hooks[k] = cfg[k];
  }
}

export function getActiveSettingsTab() {
  return activeTab;
}

function makeBtn(cls, text, onClick, title) {
  const b = el("button", cls, text);
  b.type = "button";
  if (title) b.title = title;
  if (onClick) b.addEventListener("click", onClick);
  return b;
}

function makeRow(title, desc, rightEl) {
  const row = el("div", "settings-row");
  const info = el("div", "settings-row-info");
  info.append(el("div", "settings-row-title", title));
  if (desc) info.append(el("div", "settings-row-desc", desc));
  row.append(info);
  if (rightEl) row.append(rightEl);
  return row;
}

function makeSection(title, contentEl) {
  const sec = el("div", "settings-section");
  if (title) sec.append(el("div", "settings-sec-title", title));
  sec.append(contentEl);
  return sec;
}

function makeSeg(options, currentId, onPick) {
  const wrap = el("div", "settings-seg");
  for (const opt of options) {
    wrap.append(makeBtn(`settings-seg-btn${currentId === opt.id ? " active" : ""}`, opt.label, () => onPick(opt.id)));
  }
  return wrap;
}

function makeSwitch(on, onToggle) {
  const sw = el("button", `plugin-switch${on ? " on" : ""}`);
  sw.type = "button";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", on ? "true" : "false");
  sw.append(el("span", "plugin-switch-thumb"));
  sw.addEventListener("click", onToggle);
  return sw;
}

export function closeSettingsModal() {
  hooks.$("settings-modal")?.classList.add("hidden");
}

function syncPluginSettingsNav() {
  const nav = document.querySelector(".settings-nav");
  if (!nav) return;
  nav.querySelectorAll('[data-plugin-settings="1"]').forEach((node) => node.remove());
  const sections = (Array.isArray(state.settingsSections) ? state.settingsSections : [])
    .filter((s) => !(s && typeof s.statusApiPath === "string" && UPDATER_STATUS_RE.test(s.statusApiPath)));
  let insertAfter = nav.querySelector('[data-settings-tab="models"]');
  for (const sec of sections) {
    const btn = makeBtn("settings-nav-item", sec.navLabel || sec.title, () => void openSettingsModal(`plugin:${sec.id}`));
    btn.setAttribute("data-settings-tab", `plugin:${sec.id}`);
    btn.setAttribute("data-plugin-settings", "1");
    if (insertAfter?.parentNode === nav) {
      insertAfter.insertAdjacentElement("afterend", btn);
      insertAfter = btn;
    } else {
      nav.append(btn);
    }
  }
}

export async function openSettingsModal(initialTab = "general", opts = {}) {
  hooks.closeContextMenu();
  hooks.closeModelPopup();
  hooks.togglePermPopup(false);
  hooks.closeModal(false);
  syncPluginSettingsNav();
  if (opts?.expandProvider) expandedProviderId = opts.expandProvider;
  let targetTab = initialTab;
  if (targetTab.startsWith("plugin:")) {
    const sec = (state.settingsSections ?? []).find((s) => s.id === targetTab.slice(7));
    if (sec && typeof sec.statusApiPath === "string" && UPDATER_STATUS_RE.test(sec.statusApiPath)) {
      targetTab = "about";
    }
  }
  if (targetTab !== activeTab) archivedDeleteAllConfirming = false;
  activeTab = targetTab;
  hooks.$("settings-modal")?.classList.remove("hidden");
  hooks.$("settings-open-config-btn")?.classList.toggle("hidden", activeTab !== "models");
  document.querySelectorAll(".settings-nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-settings-tab") === activeTab);
  });
  if (activeTab === "models") await hooks.refreshModels();
  renderSettingsPanel(activeTab);
}

function renderGeneralTab(titleEl, subEl, body) {
  titleEl.textContent = "通用";
  subEl.textContent = "";

  const pref = localStorage.getItem(THEME_STORAGE_KEY) || "system";
  const curFont = localStorage.getItem(FONT_SIZE_KEY) || "normal";
  const reduceOn = localStorage.getItem(REDUCE_MOTION_KEY) === "1";
  const uiBox = el("div", "settings-card-list");
  uiBox.append(
    makeRow("主题", "", makeSeg(
      [{ id: "system", label: "跟随系统" }, { id: "dark", label: "深色" }, { id: "light", label: "浅色" }],
      pref,
      (id) => { localStorage.setItem(THEME_STORAGE_KEY, id); hooks.applyThemePreference(id); renderSettingsPanel("general"); }
    )),
    makeRow("字号", "", makeSeg(
      [{ id: "compact", label: "紧凑" }, { id: "normal", label: "标准" }, { id: "comfortable", label: "舒适" }],
      curFont,
      (id) => { localStorage.setItem(FONT_SIZE_KEY, id); hooks.applyDisplayPreferences(); renderSettingsPanel("general"); }
    )),
    makeRow("减少动画", "", makeSwitch(reduceOn, () => {
      localStorage.setItem(REDUCE_MOTION_KEY, reduceOn ? "0" : "1");
      hooks.applyDisplayPreferences();
      renderSettingsPanel("general");
    }))
  );
  body.append(makeSection("界面", uiBox));

  const permSel = document.createElement("select");
  permSel.className = "settings-select";
  for (const opt of hooks.permissionOptions) {
    const o = document.createElement("option");
    o.value = opt.mode;
    o.textContent = opt.label;
    permSel.append(o);
  }
  permSel.value = state.permissionMode;
  permSel.addEventListener("change", async () => {
    await hooks.setPermissionMode(permSel.value);
    renderSettingsPanel("general");
  });

  const execBox = el("div", "settings-card-list");
  execBox.append(
    makeRow("运行模式", "", makeSeg(
      [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
      state.mode,
      async (id) => { await hooks.setRuntimeMode(id); renderSettingsPanel("general"); }
    )),
    makeRow("权限档位", "", permSel)
  );
  body.append(makeSection("执行", execBox));

  const wsBox = el("div", "settings-card-list");
  const curWsRow = makeRow("当前工作区", state.cwd || "未设置", makeBtn("ui-btn small", "切换目录", () => {
    closeSettingsModal();
    hooks.requestSwitchWorkspace(null);
  }));
  if (state.cwd) curWsRow.title = state.cwd;
  wsBox.append(curWsRow);
  const curNorm = (state.cwd || "").trim().replace(/[\\/]+$/, "").toLowerCase();
  for (const wsPath of hooks.readSavedWorkspaces()) {
    if (wsPath.toLowerCase() === curNorm) continue;
    const acts = el("div", "settings-row-actions");
    acts.append(
      makeBtn("ui-btn small", "打开", () => { closeSettingsModal(); hooks.requestSwitchWorkspace(wsPath); }),
      makeBtn("ui-btn small", "移除", () => {
        const next = hooks.readSavedWorkspaces().filter((x) => x.toLowerCase() !== wsPath.toLowerCase());
        localStorage.setItem(SAVED_WORKSPACES_KEY, JSON.stringify(next));
        hooks.renderSavedWorkspacesList();
        renderSettingsPanel("general");
      }, "从历史记录移除")
    );
    const wsRow = makeRow(hooks.workspaceBasename(wsPath), wsPath, acts);
    wsRow.title = wsPath;
    wsBox.append(wsRow);
  }
  body.append(makeSection("工作区", wsBox));
}

function renderModelsTab(titleEl, subEl, body) {
  titleEl.textContent = "模型";
  subEl.textContent = "";
  const providers = state.modelProviders ?? [];
  const allModels = state.models ?? [];
  if (expandedProviderId === null) {
    const activeModel = allModels.find((m) => m.active);
    if (activeModel?.provider && providers.some((p) => p.id === activeModel.provider)) {
      expandedProviderId = activeModel.provider;
    }
  }
  const listWrap = el("div", "provider-accordion-list");
  if (providers.length === 0) {
    listWrap.append(el("div", "settings-empty", "暂无模型提供商"));
  }
  for (const p of providers) {
    const isExpanded = expandedProviderId === p.id;
    const pModels = allModels.filter((m) => m.provider === p.id);
    const activeInProvider = pModels.find((m) => m.active);
    const card = el("div", `provider-card${isExpanded ? " expanded" : ""}`);
    const headRow = el("div", "provider-card-head");
    const headLeft = el("div", "provider-head-left");
    headLeft.append(el("span", "provider-name", p.displayName));
    if (!p.builtin) headLeft.append(el("span", "provider-tag", "自定义"));
    if (activeInProvider) {
      headLeft.append(el("span", "provider-active-chip", formatModelDisplayName(activeInProvider.model)));
    }
    const keyPill = el(
      "span",
      `settings-pill${p.hasApiKey ? " ok" : ""}`,
      p.hasApiKey ? "已配置" : "未配置"
    );
    keyPill.title = p.hasApiKey ? (p.apiKeySource === "stored" ? "API 密钥已保存" : "环境变量") : "尚未配置 API 密钥";
    headLeft.append(keyPill);
    const headRight = el("div", "provider-head-actions");
    headRight.append(el("span", "settings-meta-text", `${pModels.length} 个模型`));
    headRight.append(makeBtn("ui-btn small", isExpanded ? "收起" : "展开", (ev) => {
      ev.stopPropagation();
      expandedProviderId = isExpanded ? "" : p.id;
      renderSettingsPanel("models");
    }));
    if (!p.builtin) {
      headRight.append(makeBtn("ui-btn small danger", "删除", async (ev) => {
        ev.stopPropagation();
        try {
          await api(`/api/models/providers/${encodeURIComponent(p.id)}`, { method: "DELETE" });
          showToast(`已删除 ${p.displayName}`);
          if (expandedProviderId === p.id) expandedProviderId = null;
          await hooks.refreshModels();
          renderSettingsPanel("models");
        } catch (err) { showToast(`删除失败: ${err?.message || err}`, "error"); }
      }));
    }
    headRow.append(headLeft, headRight);
    headRow.addEventListener("click", () => { expandedProviderId = isExpanded ? "" : p.id; renderSettingsPanel("models"); });
    card.append(headRow);

    if (isExpanded) {
      const detail = el("div", "provider-card-body");
      if (p.apiKeyEnv) {
        const keySec = el("div", "provider-field");
        const keyRow = el("div", "provider-key-row");
        const keyInput = document.createElement("input");
        keyInput.type = "password";
        keyInput.className = "ui-input";
        keyInput.autocomplete = "off";
        keyInput.placeholder = p.hasApiKey ? (p.maskedApiKey || "••••••••") : `输入 ${p.apiKeyEnv}…`;
        keyRow.append(keyInput, makeBtn("ui-btn primary small", "保存密钥", async () => {
          const val = keyInput.value.trim();
          if (!val) { showToast("请先输入 API 密钥", "error"); return; }
          try {
            await post("/api/models/key", { envName: p.apiKeyEnv, apiKey: val });
            showToast(`已保存 ${p.displayName} API 密钥`);
            await hooks.refreshModels();
            await hooks.refreshState();
            renderSettingsPanel("models");
          } catch (err) { showToast(`保存失败: ${err?.message || err}`, "error"); }
        }));
        keySec.append(el("div", "provider-field-label", "API Key"), keyRow);
        detail.append(keySec);
      }

      const modelsSec = el("div", "provider-field");
      const modelsHead = el("div", "provider-models-head");
      const acts = el("div", "provider-head-actions");
      const testRes = el("div", "provider-test-result hidden");
      if (p.hasApiKey) {
        const tBtn = makeBtn("ui-btn small", "测试连接", async () => {
          tBtn.disabled = true; tBtn.textContent = "测试中…";
          testRes.className = "provider-test-result"; testRes.textContent = "正在验证…";
          const t0 = performance.now();
          try {
            const res = await post("/api/models/discover", { providerId: p.id });
            testRes.className = "provider-test-result ok";
            testRes.textContent = `✓ ${Math.round(performance.now() - t0)} ms · ${Array.isArray(res.models) ? res.models.length : 0} 个模型`;
          } catch (err) {
            testRes.className = "provider-test-result err";
            testRes.textContent = `✗ ${err?.message || err}`;
          } finally { tBtn.disabled = false; tBtn.textContent = "测试连接"; }
        });
        acts.append(tBtn);
      }
      acts.append(
        makeBtn("ui-btn small", "同步模型", () => { closeSettingsModal(); void hooks.openDiscoverModal(p, false); }),
        makeBtn("ui-btn small", "编辑配置", () => { closeSettingsModal(); hooks.openProviderEditorModal(p, false); })
      );
      modelsHead.append(el("div", "provider-field-label", `模型列表（${pModels.length}）`), acts);
      modelsSec.append(modelsHead, testRes);

      const mList = el("div", "provider-model-list");
      if (pModels.length === 0) mList.append(el("div", "provider-model-empty", "暂无模型"));
      for (const m of pModels) {
        const mRow = makeBtn(`provider-model-row${m.active ? " active" : ""}`, "", async () => {
          if (!p.hasApiKey) { showToast(`请先配置 ${p.displayName} API Key`, "error"); return; }
          await hooks.selectModelAndThinking(m, undefined);
          renderSettingsPanel("models");
        });
        const mLeft = el("div", "provider-model-left");
        mLeft.append(el("span", "provider-model-name", formatModelDisplayName(m.model)), el("span", "provider-model-id", m.model));
        mRow.append(mLeft, el("span", "provider-model-status", m.active ? "✓ 当前" : p.hasApiKey ? "" : "需密钥"));
        mList.append(mRow);
      }
      modelsSec.append(mList);
      detail.append(modelsSec);
      card.append(detail);
    }
    listWrap.append(card);
  }
  body.append(listWrap);

  const footer = el("div", "settings-models-footer");
  footer.append(makeBtn("ui-btn small", "+ 添加提供商", () => { closeSettingsModal(); hooks.openProviderEditorModal(undefined, false); }));
  body.append(footer);
}

function renderArchivedTab(titleEl, subEl, body) {
  titleEl.textContent = "已归档";
  subEl.textContent = "";
  const archivedSet = hooks.getArchivedSessionSet();
  const archived = state.sessions.filter((s) => archivedSet.has(s.sessionId));
  if (archived.length > 0) {
    const toolbar = el("div", "settings-toolbar-split");
    const acts = el("div", "settings-row-actions");
    if (!archivedDeleteAllConfirming) {
      toolbar.append(el("span", "settings-meta-text", `共 ${archived.length} 个已归档会话`));
      acts.append(
        makeBtn("ui-btn small", "全部恢复", () => { hooks.saveArchivedSessionSet(new Set()); hooks.renderSessionDrawer(); renderSettingsPanel("archived"); showToast("已恢复全部归档会话"); }),
        makeBtn("ui-btn small danger", "全部删除", () => { archivedDeleteAllConfirming = true; renderSettingsPanel("archived"); })
      );
      toolbar.append(acts);
    } else {
      const cancelBtn = makeBtn("ui-btn small", "取消", () => { archivedDeleteAllConfirming = false; renderSettingsPanel("archived"); });
      const confirmBtn = makeBtn("ui-btn small danger", `确认删除 (${archived.length})`, async () => {
        confirmBtn.disabled = true; cancelBtn.disabled = true; confirmBtn.textContent = "删除中…";
        const targetIds = archived.map((s) => s.sessionId);
        try {
          const res = await post("/api/sessions/batch-delete", { sessionIds: targetIds });
          hooks.saveArchivedSessionSet(new Set()); archivedDeleteAllConfirming = false;
          await hooks.refreshSessions(); await hooks.refreshState(); await hooks.reloadCurrentMessages();
          renderSettingsPanel("archived");
          showToast(`已删除 ${typeof res?.deletedCount === "number" ? res.deletedCount : targetIds.length} 个会话`);
        } catch (err) {
          confirmBtn.disabled = false; cancelBtn.disabled = false; confirmBtn.textContent = `确认删除 (${targetIds.length})`;
          showToast(`批量删除失败: ${err?.message || err}`, "error");
        }
      });
      toolbar.append(el("span", "archived-confirm-hint", `确认彻底删除这 ${archived.length} 个会话？`));
      acts.append(confirmBtn, cancelBtn);
      toolbar.append(acts);
    }
    body.append(toolbar);
  } else {
    archivedDeleteAllConfirming = false;
  }

  const listBox = el("div", "settings-card-list");
  if (archived.length === 0) {
    listBox.append(el("div", "settings-empty", "暂无已归档会话"));
  } else {
    for (const s of archived) {
      const acts = el("div", "settings-row-actions");
      acts.append(
        makeBtn("ui-btn small", "恢复", () => hooks.unarchiveSessionById(s.sessionId)),
        makeBtn("ui-btn small danger", "删除", () => void hooks.deleteSessionById(s.sessionId))
      );
      const relTime = s.updatedAt ? formatRelativeTime(s.updatedAt) : "";
      const metaDesc = relTime ? `${s.messageCount} 条消息 · ${relTime}` : `${s.messageCount} 条消息`;
      const row = makeRow((s.preview && s.preview.trim()) || `会话 ${s.sessionId.slice(0, 8)}`, metaDesc, acts);
      row.title = s.sessionId;
      listBox.append(row);
    }
  }
  body.append(listBox);
}

function renderAboutTab(titleEl, subEl, body) {
  titleEl.textContent = "关于与更新";
  subEl.textContent = "";

  const statusUrl = resolveUpdaterStatusUrl();
  const data = state.updaterStatus && typeof state.updaterStatus === "object" ? state.updaterStatus : null;
  if (statusUrl && !data && !aboutLoading) {
    aboutLoading = true;
    void api(statusUrl)
      .then((res) => {
        if (res && typeof res === "object") state.updaterStatus = res;
      })
      .catch(() => {})
      .finally(() => {
        aboutLoading = false;
        if (activeTab === "about") renderSettingsPanel("about");
      });
  }

  const prodName = data?.productName || state.brand?.productName || "LinCode";
  const curVer = data?.currentVersion || state.version || "";
  const prod = data?.product && typeof data.product === "object" ? data.product : null;
  const fw = data?.framework && typeof data.framework === "object" ? data.framework : null;
  const avail = data?.available && typeof data.available === "object" ? data.available : null;
  const job = data?.job && typeof data.job === "object" ? data.job : null;
  const running = job?.status === "running" || job?.restarting === true;
  if (running) hooks.ensureUpdaterPollingIfRunning();
  const checking = state.updaterChecking === true;
  const hasJobActivity = Boolean(
    job && (job.status === "running" || job.status === "done" || job.status === "error" || job.restarting)
  );
  const hasProdUpdate = Boolean(prod?.hasUpdate);
  const hasFwUpdate = Boolean(fw?.hasUpdate);
  const hasAnyUpdate = hasProdUpdate || hasFwUpdate;
  const targetVer = (hasProdUpdate && prod?.latestVersion)
    ? String(prod.latestVersion)
    : (hasFwUpdate && fw?.latestVersion)
      ? String(fw.latestVersion)
      : (avail?.hasUpdate && avail.latestVersion)
        ? String(avail.latestVersion)
        : "";

  const hero = el("div", "about-hero-card");
  const top = el("div", "about-hero-top");

  const brandWrap = el("div", "about-hero-brand");
  brandWrap.append(createLinCodeLogoSvg("about-hero-logo", prodName));
  const titleStack = el("div", "about-hero-title-stack");
  const titleRow = el("div", "about-hero-title-row");
  titleRow.append(createLinCodeWordmarkSvg("lincode-wordmark-about", prodName));
  if (curVer) titleRow.append(el("span", "about-version-chip", `v${curVer}`));
  if (running) {
    titleRow.append(el("span", "settings-pill warn", "更新进行中"));
  } else if (checking) {
    titleRow.append(el("span", "settings-pill", "检查中…"));
  } else if (hasProdUpdate && prod?.latestVersion) {
    titleRow.append(el("span", "settings-pill warn", `新版本 v${prod.latestVersion}`));
  } else if (!hasProdUpdate && hasFwUpdate) {
    titleRow.append(el("span", "settings-pill warn", "框架有新版本"));
  } else if (data?.checked && data.ok === false) {
    titleRow.append(el("span", "settings-pill error", "检查失败"));
  } else if (data?.checked && !hasAnyUpdate) {
    titleRow.append(el("span", "settings-pill ok", "已是最新"));
  }
  titleStack.append(titleRow);
  brandWrap.append(titleStack);

  const actions = el("div", "about-hero-actions");
  if (statusUrl) {
    const checkBtn = makeBtn(
      `ui-btn ${hasProdUpdate ? "" : "primary "}small`,
      checking ? "检查中…" : (hasAnyUpdate ? "重新检查" : "检查更新"),
      () => { void hooks.runUpdaterCheck(); }
    );
    checkBtn.disabled = checking || running;
    actions.append(checkBtn);

    if (hasAnyUpdate && !running && targetVer) {
      actions.append(makeBtn("ui-btn small", "跳过此版本", () => {
        hooks.skipCurrentUpdateVersion();
        closeSettingsModal();
      }));
    }

    if (hasProdUpdate) {
      if (prod?.canInstall) {
        const updateBtn = makeBtn(
          "ui-btn primary small",
          running ? "更新中…" : `立即更新 v${prod.latestVersion}`,
          () => { void hooks.startUpdaterFullUpdate(); }
        );
        updateBtn.disabled = running;
        actions.append(updateBtn);
      } else if (prod?.releaseUrl && /^https:\/\/github\.com\//.test(prod.releaseUrl)) {
        const link = document.createElement("a");
        link.className = "ui-btn primary small about-link-btn";
        link.href = prod.releaseUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "发布页 ↗";
        actions.append(link);
      }
    }
  }
  top.append(brandWrap, actions);
  hero.append(top);

  if (fw) {
    const fwRow = el("div", "about-fw-row");
    const fwLeft = el("div", "about-hero-title-row");
    fwLeft.append(el("span", "settings-row-title", `${fw.name || "LinCode"} 框架`));
    const fwVer = fw.hasUpdate && fw.latestVersion
      ? `v${fw.currentVersion} → v${fw.latestVersion}`
      : `v${fw.currentVersion || ""}`;
    fwLeft.append(el("span", "about-version-chip", fwVer));
    if (fw.hasUpdate) fwLeft.append(el("span", "settings-pill warn", "有新版本"));
    else if (data?.checked) fwLeft.append(el("span", "settings-pill ok", "最新"));
    fwRow.append(fwLeft);
    if (statusUrl && fw.hasUpdate && fw.canInstall !== false) {
      const fwBtn = makeBtn(
        `ui-btn ${hasProdUpdate ? "" : "primary "}small`,
        running ? "更新中…" : "更新框架",
        () => { void hooks.startUpdaterFrameworkUpdate(); }
      );
      fwBtn.disabled = running;
      fwRow.append(fwBtn);
    }
    hero.append(fwRow);
  }

  if (checking && !hasJobActivity) {
    const strip = el("div", "update-progress-strip");
    const head = el("div", "update-progress-head");
    head.append(el("span", "truncate", "正在检查最新版本…"));
    strip.append(head);
    hero.append(strip);
  }

  if (hasJobActivity) {
    const progressView = resolveUpdateProgressView(job);
    const strip = el("div", `update-progress-strip${job?.restarting ? " is-restarting" : ""}${job?.status === "error" ? " is-error" : ""}`);
    const head = el("div", "update-progress-head");
    const meta = el("div", "update-progress-meta");
    if (progressView.stepCounter) {
      meta.append(el("span", "update-step-counter", progressView.stepCounter));
    }
    meta.append(el("span", "about-version-chip", `${progressView.percent}%`));
    head.append(el("span", "truncate", progressView.headline), meta);
    const track = el("div", "update-progress-track");
    const fill = el("div", "update-progress-fill");
    fill.style.width = `${progressView.percent}%`;
    track.append(fill);
    strip.append(head, track);
    if (progressView.steps.length > 0) {
      const stepsList = el("div", "update-steps-list");
      for (const step of progressView.steps) {
        const iconText = step.status === "done"
          ? "✓"
          : step.status === "in_progress"
            ? "⟳"
            : step.status === "error"
              ? "✗"
              : "○";
        const row = el("div", `update-step-row status-${step.status}`);
        row.append(
          el("span", "update-step-icon", iconText),
          el("span", "update-step-label", step.label)
        );
        if (step.detail) {
          row.append(el("span", "update-step-detail truncate", step.detail));
        }
        stepsList.append(row);
      }
      strip.append(stepsList);
    }
    hero.append(strip);
  }

  const notesText = job?.releaseNotes || (hasProdUpdate ? prod?.releaseNotes : "") || (hasFwUpdate ? fw?.releaseNotes : "") || "";
  const releaseUrl = job?.releaseUrl || (hasProdUpdate ? prod?.releaseUrl : "") || (hasFwUpdate ? fw?.releaseUrl : "") || "";
  const publishedAt = (hasProdUpdate ? prod?.publishedAt : hasFwUpdate ? fw?.publishedAt : "") || avail?.publishedAt || "";
  const showHeroReleaseLink = Boolean(
    statusUrl && hasProdUpdate && !prod?.canInstall && prod?.releaseUrl && /^https:\/\/github\.com\//.test(prod.releaseUrl)
  );
  if (notesText) {
    const notesHead = el("div", "update-notes-head");
    notesHead.append(el("span", "", "更新内容"));
    if (!showHeroReleaseLink && releaseUrl && /^https:\/\/github\.com\//.test(releaseUrl)) {
      const link = document.createElement("a");
      link.className = "update-notes-link";
      link.href = releaseUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "GitHub 发布页 ↗";
      notesHead.append(link);
    }
    const notesWrap = el("div", "about-notes-wrap");
    let displayNotes = String(notesText).trim();
    if (!/^\[[^\]]+\]/.test(displayNotes) && targetVer) {
      const datePart = typeof publishedAt === "string" && publishedAt.length >= 10 ? ` - ${publishedAt.slice(0, 10)}` : "";
      displayNotes = `[${targetVer}]${datePart}\n\n${displayNotes}`;
    }
    renderSafeMarkdown(notesWrap, displayNotes, { repo: data?.repo });
    hero.append(notesHead, notesWrap);
  }

  body.append(hero);

  const installModeLabelMap = {
    sea: "单文件程序 (SEA)",
    npm: "npm 包",
    git: "Git 源码",
    source: "源码目录"
  };
  const envBox = el("div", "settings-card-list");
  const cwdVal = el("span", "settings-row-value", state.cwd || "未设置");
  if (state.cwd) cwdVal.title = state.cwd;
  envBox.append(
    makeRow("工作区", "", cwdVal),
    ...(data?.installMode
      ? [makeRow("安装方式", "", el("span", "settings-row-value", installModeLabelMap[data.installMode] || String(data.installMode)))]
      : []),
    makeRow("环境诊断", "", makeBtn("ui-btn small", "运行自检", () => {
      closeSettingsModal();
      void hooks.openDoctorModal();
    }))
  );
  body.append(makeSection("环境", envBox));
}

export function renderSettingsPanel(tab) {
  const titleEl = hooks.$("settings-panel-title");
  const subEl = hooks.$("settings-panel-subtitle");
  const body = hooks.$("settings-panel-body");
  if (!body || !titleEl || !subEl) return;
  body.replaceChildren();

  if (tab.startsWith("plugin:")) {
    const section = (state.settingsSections ?? []).find((s) => s.id === tab.slice(7));
    if (section) { void renderPluginSettingsPanel(section, titleEl, subEl, body); return; }
  }
  if (tab === "general") { renderGeneralTab(titleEl, subEl, body); return; }
  if (tab === "models") { renderModelsTab(titleEl, subEl, body); return; }
  if (tab === "archived") { renderArchivedTab(titleEl, subEl, body); return; }
  if (tab === "maintenance") { void renderMaintenanceTab(titleEl, subEl, body, { makeBtn, makeRow, makeSection, makeSwitch }); return; }

  if (tab === "help") {
    titleEl.textContent = "命令";
    subEl.textContent = "";
    const cmdList = el("div", "settings-card-list");
    for (const [cmd, desc] of [
      ["/plan", "只读规划"],
      ["/build", "读写构建"],
      ["/compact", "压缩上下文"],
      ["/fork", "分叉会话"],
      ["/diff", "文件变更"],
      ["/doctor", "环境自检"]
    ]) {
      const row = el("div", "settings-cmd-row");
      row.append(el("span", "settings-cmd-code", cmd), el("span", "settings-cmd-desc", desc));
      cmdList.append(row);
    }
    const more = el("div", "settings-toolbar");
    more.append(
      makeBtn("ui-btn small", "查看全部命令", () => { closeSettingsModal(); hooks.openHelpModal(); }),
      makeBtn("ui-btn small", "插件与工具", () => { closeSettingsModal(); void hooks.openPluginsPage("tools"); })
    );
    body.append(cmdList, more);
    return;
  }

  if (tab === "plugins") {
    titleEl.textContent = "插件";
    subEl.textContent = "";
    const box = el("div", "settings-card-list");
    const acts = el("div", "settings-row-actions");
    acts.append(
      makeBtn("ui-btn small", "查看工具目录", () => { closeSettingsModal(); void hooks.openPluginsPage("tools"); }),
      makeBtn("ui-btn primary small", "管理插件", () => { closeSettingsModal(); void hooks.openPluginsPage(); })
    );
    const pluginCount = (state.plugins ?? []).length;
    const toolCount = (state.tools ?? []).length;
    box.append(makeRow(`已加载 ${pluginCount} 个插件`, `${toolCount} 个工具`, acts));
    body.append(box);
    return;
  }

  renderAboutTab(titleEl, subEl, body);
}

export async function renderPluginSettingsPanel(section, titleEl, subEl, body, preloadedData = null) {
  titleEl.textContent = section.title || section.navLabel;
  subEl.textContent = section.description || "";
  body.replaceChildren(el("div", "settings-empty", "正在加载…"));

  let data = preloadedData;
  if (!data) {
    try { data = await api(section.statusApiPath); }
    catch (err) { body.replaceChildren(el("div", "settings-empty", `加载失败: ${err?.message || err}`)); return; }
  }
  body.replaceChildren();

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
  if (data.detail) statusInfo.append(el("div", "settings-row-desc settings-desc-wrap", data.detail));
  statusRow.append(statusInfo);
  statusCard.append(statusRow);
  body.append(statusCard);

  const fields = section.fields ?? [];
  const actions = section.actions ?? [];
  const fieldInputs = new Map();
  const initialValues = data.values && typeof data.values === "object" ? data.values : {};

  const submitValues = async (overrideValues = null) => {
    const values = overrideValues ?? Object.fromEntries(Array.from(fieldInputs.entries()).map(([k, inp]) => [k, inp.value.trim()]));
    try {
      const res = await post(section.saveApiPath, { values });
      showToast(res?.message || (res?.ok ? "已保存" : "校验未通过"), res?.ok === false ? "error" : "info");
      await renderPluginSettingsPanel(section, titleEl, subEl, body, res?.state ?? null);
    } catch (err) { showToast(`保存失败: ${err?.message || err}`, "error"); }
  };

  if (fields.length > 0) {
    const formCard = el("div", "settings-card-list");
    for (const field of fields) {
      if (field.type === "select" && Array.isArray(field.options) && field.options.length > 0) {
        const input = document.createElement("select");
        input.className = "settings-select";
        for (const opt of field.options) {
          const option = document.createElement("option");
          option.value = String(opt.value ?? "");
          option.textContent = String(opt.label ?? opt.value ?? "");
          input.append(option);
        }
        const initial = typeof initialValues[field.key] === "string" ? initialValues[field.key] : "";
        input.value = field.options.some((o) => String(o.value) === initial) ? initial : String(field.options[0].value ?? "");
        fieldInputs.set(field.key, input);
        formCard.append(makeRow(field.label, field.description || "", input));
      } else {
        const stack = el("div", "settings-field-stack");
        stack.append(el("div", "settings-row-title", field.label));
        if (field.description) stack.append(el("div", "settings-row-desc settings-desc-wrap", field.description));
        const input = document.createElement("input");
        input.type = "text"; input.className = "ui-input"; input.autocomplete = "off";
        input.placeholder = field.placeholder || "";
        input.value = typeof initialValues[field.key] === "string" ? initialValues[field.key] : "";
        fieldInputs.set(field.key, input);
        stack.append(input);
        formCard.append(stack);
      }
    }
    const toolbar = el("div", "settings-toolbar");
    const saveBtn = makeBtn("ui-btn primary small", section.saveLabel || "保存");
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try { await submitValues(); } finally { saveBtn.disabled = false; }
    });
    toolbar.append(saveBtn);
    for (const act of actions) {
      const vCls = act.variant === "primary" ? "primary " : act.variant === "danger" ? "danger " : "";
      const actBtn = makeBtn(`ui-btn ${vCls}small`, act.label, async () => {
        actBtn.disabled = true; const orig = actBtn.textContent; actBtn.textContent = "处理中…";
        try {
          const res = (act.method || "POST") === "GET" ? await api(act.apiPath) : await post(act.apiPath, {});
          showToast(res?.message || "操作已完成", res?.ok === false ? "error" : "info");
          await renderPluginSettingsPanel(section, titleEl, subEl, body, res?.state ?? null);
        } catch (err) {
          showToast(`操作失败: ${err?.message || err}`, "error");
          actBtn.disabled = false; actBtn.textContent = orig;
        }
      });
      toolbar.append(actBtn);
    }
    const formSec = makeSection("配置", formCard);
    formSec.append(toolbar);
    body.append(formSec);
  } else if (actions.length > 0) {
    const toolbar = el("div", "settings-toolbar");
    for (const act of actions) {
      const vCls = act.variant === "primary" ? "primary " : act.variant === "danger" ? "danger " : "";
      const actBtn = makeBtn(`ui-btn ${vCls}small`, act.label, async () => {
        actBtn.disabled = true; const orig = actBtn.textContent; actBtn.textContent = "处理中…";
        try {
          const res = (act.method || "POST") === "GET" ? await api(act.apiPath) : await post(act.apiPath, {});
          showToast(res?.message || "操作已完成", res?.ok === false ? "error" : "info");
          await renderPluginSettingsPanel(section, titleEl, subEl, body, res?.state ?? null);
        } catch (err) {
          showToast(`操作失败: ${err?.message || err}`, "error");
          actBtn.disabled = false; actBtn.textContent = orig;
        }
      });
      toolbar.append(actBtn);
    }
    body.append(toolbar);
  }

  if (Array.isArray(data.candidates) && data.candidates.length > 0) {
    const candBox = el("div", "settings-card-list");
    const primaryKey = section.fields?.[0]?.key || "cliPath";
    for (const c of data.candidates) {
      const useBtn = makeBtn("ui-btn small", c.active ? "当前" : "选用", () => {
        const inp = fieldInputs.get(primaryKey);
        if (inp) inp.value = c.path;
        void submitValues({ [primaryKey]: c.path });
      });
      useBtn.disabled = Boolean(c.active);
      candBox.append(makeRow(c.path, c.source || "", useBtn));
    }
    body.append(makeSection(`候选路径 (${data.candidates.length})`, candBox));
  }

  if (Array.isArray(data.guide) && data.guide.length > 0) {
    const guideDisc = document.createElement("details");
    guideDisc.className = "settings-disclosure subtle";
    const summary = document.createElement("summary");
    summary.className = "settings-disclosure-summary";
    summary.append(el("span", "settings-disclosure-left", "说明"));
    const guideBody = el("div", "settings-disclosure-body");
    for (const line of data.guide) guideBody.append(el("div", "settings-guide-line", String(line)));
    guideDisc.append(summary, guideBody);
    body.append(guideDisc);
  }
}
