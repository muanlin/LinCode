/**
 * LinCode Desktop Embedded UI - 设置面板「模型」配置页 (settings-models.js)
 * 两层平铺架构：主页（已配置置顶 + 未配置置底）→ 提供商配置/添加子页。
 * 全部通过 DOM API 安全渲染，零折叠隐藏。
 */

import {
  formatModelCapacity,
  resolveProviderModels,
  sortModelProviders
} from "./formatters.js";
import { el, showToast } from "./markdown.js";
import { api, post, state } from "./state.js";

let activeSubview = null;
let deleteConfirmId = null;
let draftModels = [];
const discoverStateByKey = new Map();

export function isModelsSubviewOpen() {
  return activeSubview !== null;
}

export function resetModelsSubview() {
  activeSubview = null;
  deleteConfirmId = null;
  draftModels = [];
}

export function openProviderSubview(providerId) {
  deleteConfirmId = null;
  if (providerId) {
    activeSubview = { mode: "edit", providerId };
  } else {
    activeSubview = { mode: "create" };
    draftModels = [];
  }
}

function makeBackBtn(text, onClick) {
  const btn = el("button", "settings-subview-back", text);
  btn.type = "button";
  btn.addEventListener("click", onClick);
  return btn;
}

function toProviderPayload(provider, modelsOverride) {
  const models = Array.isArray(modelsOverride) ? modelsOverride : (provider.models ?? []);
  return {
    id: provider.id,
    displayName: provider.displayName,
    api: provider.api,
    baseUrl: provider.baseUrl,
    ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
    ...(provider.fallbackApiKeyEnvs ? { fallbackApiKeyEnvs: provider.fallbackApiKeyEnvs } : {}),
    ...(provider.thinkingStyle ? { thinkingStyle: provider.thinkingStyle } : {}),
    ...(provider.timeoutMs !== undefined ? { timeoutMs: provider.timeoutMs } : {}),
    ...(provider.temperature !== undefined ? { temperature: provider.temperature } : {}),
    ...(provider.defaultMaxTokens !== undefined ? { defaultMaxTokens: provider.defaultMaxTokens } : {}),
    ...(provider.maxCalls !== undefined ? { maxCalls: provider.maxCalls } : {}),
    ...(provider.extraHeaders ? { extraHeaders: provider.extraHeaders } : {}),
    models: models.map((m) => ({
      id: m.id,
      ...(m.displayName ? { displayName: m.displayName } : {}),
      ...(m.description ? { description: m.description } : {}),
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
      ...(m.defaultMaxTokens !== undefined ? { defaultMaxTokens: m.defaultMaxTokens } : {}),
      ...(m.thinking !== undefined ? { thinking: m.thinking } : {}),
      ...(Array.isArray(m.thinkingLevels) ? { thinkingLevels: m.thinkingLevels } : {})
    }))
  };
}

function getDiscoverState(key) {
  let st = discoverStateByKey.get(key);
  if (!st) {
    st = { loading: false, error: "", models: null, query: "", selectedIds: new Set() };
    discoverStateByKey.set(key, st);
  }
  return st;
}

function makeLabeledField(labelText, inputEl, hintText) {
  const wrap = el("div", "provider-form-field");
  wrap.append(el("label", "provider-field-label", labelText), inputEl);
  if (hintText) wrap.append(el("div", "settings-row-desc", hintText));
  return wrap;
}

function makeSelect(options, currentValue) {
  const sel = document.createElement("select");
  sel.className = "settings-select provider-full-input";
  for (const opt of options) {
    const o = document.createElement("option");
    o.value = opt.value;
    o.textContent = opt.label;
    sel.append(o);
  }
  sel.value = options.some((o) => o.value === currentValue) ? currentValue : options[0].value;
  return sel;
}

function renderModelsOverview(titleEl, subEl, body, ui) {
  const { makeBtn } = ui;
  titleEl.textContent = "模型";
  subEl.textContent = "";
  body.replaceChildren();
  body.scrollTop = 0;

  const sorted = sortModelProviders(state.modelProviders ?? []);
  const allPresets = state.models ?? [];
  const activeSelection = state.activeProvider ?? null;
  const configured = sorted.filter((p) => p.hasApiKey);
  const unconfigured = sorted.filter((p) => !p.hasApiKey);

  const makeAddProviderBtn = () =>
    makeBtn("ui-btn primary small", "添加提供商", () => {
      openProviderSubview(null);
      renderModelsTab(titleEl, subEl, body, ui);
    });

  if (sorted.length === 0) {
    const emptySec = el("div", "settings-section");
    const head = el("div", "provider-sec-head");
    head.append(el("div", "settings-sec-title", "提供商"), makeAddProviderBtn());
    const emptyCard = el("div", "settings-card-list");
    emptyCard.append(el("div", "settings-empty", "当前配置未启用模型管理器，暂无可用提供商"));
    emptySec.append(head, emptyCard);
    body.append(emptySec);
    return;
  }

  // ── 区块 1：已配置提供商（置顶） ──
  if (configured.length > 0) {
    const cfgSec = el("div", "settings-section");
    const cfgHead = el("div", "provider-sec-head");
    cfgHead.append(el("div", "settings-sec-title", "已配置"), makeAddProviderBtn());
    cfgSec.append(cfgHead);

    const listWrap = el("div", "provider-list");
    for (const p of configured) {
      const pModels = resolveProviderModels(p, allPresets, activeSelection);
      const card = el("div", `provider-overview-card${p.active ? " is-active" : ""}`);

      const top = el("div", "provider-card-top");
      const topLeft = el("div", "provider-head-left");
      topLeft.append(el("span", "provider-name", p.displayName));
      if (!p.builtin) topLeft.append(el("span", "provider-tag", "自定义"));
      const keyHint = p.maskedApiKey || (p.apiKeySource === "env" ? "环境变量" : "");
      if (keyHint) topLeft.append(el("span", "provider-key-hint", keyHint));

      const configBtn = makeBtn("ui-btn small", "配置", () => {
        openProviderSubview(p.id);
        renderModelsTab(titleEl, subEl, body, ui);
      });
      top.append(topLeft, configBtn);
      card.append(top);

      if (pModels.length === 0) {
        card.append(el("div", "provider-model-empty", "暂无模型"));
      } else {
        const chips = el("div", "provider-chip-list");
        for (const m of pModels) {
          const cap = formatModelCapacity(m.contextWindow, m.maxOutputTokens);
          const chipTitle = [m.modelId, cap].filter(Boolean).join(" · ");
          const chip = makeBtn(`provider-model-chip${m.active ? " active" : ""}`, m.displayName, async () => {
            if (m.active) return;
            const entry = m.presetEntry ?? { id: m.presetId, model: m.modelId, active: false };
            await ui.selectModelAndThinking(entry, undefined);
            renderModelsTab(titleEl, subEl, body, ui);
          }, chipTitle);
          chips.append(chip);
        }
        card.append(chips);
      }

      listWrap.append(card);
    }
    cfgSec.append(listWrap);
    body.append(cfgSec);
  }

  // ── 区块 2：未配置提供商（置底，紧凑单行） ──
  if (unconfigured.length > 0) {
    const uncfgSec = el("div", "settings-section");
    const uncfgHead = el("div", "provider-sec-head");
    uncfgHead.append(el("div", "settings-sec-title", "未配置"));
    if (configured.length === 0) {
      uncfgHead.append(makeAddProviderBtn());
    }
    uncfgSec.append(uncfgHead);

    const cardList = el("div", "settings-card-list");
    for (const p of unconfigured) {
      const row = el("div", "provider-unconfigured-row");
      const left = el("div", "provider-head-left");
      left.append(el("span", "provider-name", p.displayName));
      if (!p.builtin) left.append(el("span", "provider-tag", "自定义"));

      const configBtn = makeBtn("ui-btn small", "配置", () => {
        openProviderSubview(p.id);
        renderModelsTab(titleEl, subEl, body, ui);
      });
      row.append(left, configBtn);
      cardList.append(row);
    }
    uncfgSec.append(cardList);
    body.append(uncfgSec);
  }
}

function renderProviderSubview(titleEl, subEl, body, ui) {
  const { makeBtn, makeSection } = ui;
  const isCreate = activeSubview?.mode === "create";
  const providers = state.modelProviders ?? [];
  const provider = isCreate ? null : providers.find((p) => p.id === activeSubview?.providerId) ?? null;

  if (!isCreate && !provider) {
    resetModelsSubview();
    renderModelsOverview(titleEl, subEl, body, ui);
    return;
  }

  titleEl.textContent = isCreate ? "添加提供商" : provider.displayName;
  subEl.textContent = "";
  body.replaceChildren();
  body.scrollTop = 0;

  const backToOverview = () => {
    resetModelsSubview();
    renderModelsTab(titleEl, subEl, body, ui);
  };
  body.append(makeBackBtn("返回模型", backToOverview));

  const discoverKey = isCreate ? "__create__" : provider.id;
  const discState = getDiscoverState(discoverKey);

  // ── 区块 1：连接配置 ──
  const formCard = el("div", "settings-card-list");
  const formBody = el("div", "provider-subview-form");

  const grid = el("div", "provider-form-grid");
  const idInput = document.createElement("input");
  idInput.type = "text";
  idInput.className = "ui-input provider-full-input";
  idInput.autocomplete = "off";
  idInput.placeholder = "例如 my-gateway";
  idInput.value = provider?.id ?? "";

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "ui-input provider-full-input";
  nameInput.autocomplete = "off";
  nameInput.placeholder = "例如 自建网关";
  nameInput.value = provider?.displayName ?? "";

  const apiSelect = makeSelect([
    { value: "openai-completions", label: "OpenAI 兼容" },
    { value: "anthropic-messages", label: "Anthropic Messages" },
    { value: "google-generative-ai", label: "Gemini API" }
  ], provider?.api ?? "openai-completions");

  const thinkingSelect = makeSelect([
    { value: "none", label: "默认" },
    { value: "toggle", label: "开关" },
    { value: "deepseek-effort", label: "多档强度" }
  ], provider?.thinkingStyle ?? "none");

  if (isCreate) {
    grid.append(
      makeLabeledField("Provider ID", idInput, "小写字母开头，仅含小写字母、数字与连字符"),
      makeLabeledField("显示名称", nameInput),
      makeLabeledField("API 协议", apiSelect),
      makeLabeledField("思考参数", thinkingSelect)
    );
  } else {
    grid.append(
      makeLabeledField("显示名称", nameInput),
      makeLabeledField("API 协议", apiSelect),
      makeLabeledField("思考参数", thinkingSelect)
    );
  }
  formBody.append(grid);

  const urlInput = document.createElement("input");
  urlInput.type = "text";
  urlInput.className = "ui-input provider-full-input";
  urlInput.autocomplete = "off";
  urlInput.placeholder = "https://api.example.com/v1";
  urlInput.value = provider?.baseUrl ?? "";
  formBody.append(makeLabeledField("Base URL", urlInput));

  const keyInput = document.createElement("input");
  keyInput.type = "password";
  keyInput.className = "ui-input";
  keyInput.autocomplete = "off";
  keyInput.placeholder = provider?.hasApiKey
    ? (provider.maskedApiKey ? `已配置 ${provider.maskedApiKey}，留空保留` : "已配置密钥，留空保留")
    : (provider?.apiKeyEnv ? `输入 ${provider.apiKeyEnv}` : "输入 API Key");

  const keyField = el("div", "provider-form-field");
  const keyLabelText = provider?.apiKeyEnv ? `API Key (${provider.apiKeyEnv})` : "API Key";
  keyField.append(el("label", "provider-field-label", keyLabelText));
  const keyRow = el("div", "provider-key-row");
  keyRow.append(keyInput);

  if (!isCreate && provider.apiKeySource === "stored") {
    keyRow.append(makeBtn("ui-btn small danger", "清除密钥", async () => {
      try {
        await post("/api/models/providers", { provider: toProviderPayload(provider), clearApiKey: true });
        showToast(`已清除 ${provider.displayName} 密钥`);
        await ui.refreshModels();
        await ui.refreshState();
        renderModelsTab(titleEl, subEl, body, ui);
      } catch (err) {
        showToast(`清除失败: ${err?.message || err}`, "error");
      }
    }));
  }
  keyField.append(keyRow);
  formBody.append(keyField);

  const testResultEl = el("div", "provider-test-result hidden");
  const buildDraftPayload = (models) => {
    const cleanId = (isCreate ? idInput.value : provider.id).trim();
    const base = isCreate ? {} : toProviderPayload(provider, models);
    return {
      ...base,
      id: cleanId,
      displayName: nameInput.value.trim() || cleanId,
      api: apiSelect.value,
      baseUrl: urlInput.value.trim(),
      thinkingStyle: thinkingSelect.value,
      models: isCreate ? draftModels : (models ?? provider.models ?? [])
    };
  };

  const formActions = el("div", "provider-form-actions");
  const actionsLeft = el("div", "settings-row-actions");

  if (isCreate) {
    const createBtn = makeBtn("ui-btn primary small", "创建", async () => {
      const payload = buildDraftPayload();
      if (!payload.id || !payload.baseUrl) {
        showToast("请填写 Provider ID 与 Base URL", "error");
        return;
      }
      createBtn.disabled = true;
      try {
        const res = await post("/api/models/providers", {
          provider: payload,
          ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {})
        });
        showToast(`已创建 ${res.provider?.displayName ?? payload.id}`);
        discoverStateByKey.delete("__create__");
        await ui.refreshModels();
        await ui.refreshState();
        openProviderSubview(payload.id);
        renderModelsTab(titleEl, subEl, body, ui);
      } catch (err) {
        showToast(`创建失败: ${err?.message || err}`, "error");
      } finally {
        createBtn.disabled = false;
      }
    });
    actionsLeft.append(createBtn);
  } else {
    const saveBtn = makeBtn("ui-btn primary small", "保存", async () => {
      const typedKey = keyInput.value.trim();
      const nextDisplayName = nameInput.value.trim() || provider.id;
      const nextApi = apiSelect.value;
      const nextBaseUrl = urlInput.value.trim();
      const nextThinkingStyle = thinkingSelect.value;
      if (!nextBaseUrl) { showToast("Base URL 不能为空", "error"); return; }

      const connChanged =
        nextDisplayName !== provider.displayName ||
        nextApi !== provider.api ||
        nextBaseUrl !== provider.baseUrl ||
        nextThinkingStyle !== (provider.thinkingStyle ?? "none");

      saveBtn.disabled = true;
      try {
        if (typedKey && !connChanged && provider.apiKeyEnv) {
          await post("/api/models/key", { envName: provider.apiKeyEnv, apiKey: typedKey });
        } else {
          const payload = buildDraftPayload(provider.models);
          await post("/api/models/providers", {
            provider: payload,
            ...(typedKey ? { apiKey: typedKey } : {})
          });
        }
        keyInput.value = "";
        showToast(`已保存 ${nextDisplayName}`);
        await ui.refreshModels();
        await ui.refreshState();
        renderModelsTab(titleEl, subEl, body, ui);
      } catch (err) {
        showToast(`保存失败: ${err?.message || err}`, "error");
      } finally {
        saveBtn.disabled = false;
      }
    });
    actionsLeft.append(saveBtn);
  }

  const testBtn = makeBtn("ui-btn small", "测试连接", async () => {
    const baseUrl = urlInput.value.trim();
    if (!baseUrl) { showToast("请先填写 Base URL", "error"); return; }
    testBtn.disabled = true;
    testBtn.textContent = "测试中…";
    testResultEl.className = "provider-test-result";
    testResultEl.textContent = "正在验证连接…";
    const t0 = performance.now();
    try {
      const typedKey = keyInput.value.trim();
      const res = await post("/api/models/discover", {
        ...(!isCreate ? { providerId: provider.id } : {}),
        baseUrl,
        api: apiSelect.value,
        ...(typedKey ? { apiKey: typedKey } : {})
      });
      const count = Array.isArray(res.models) ? res.models.length : 0;
      testResultEl.className = "provider-test-result ok";
      testResultEl.textContent = `连接成功 · ${Math.round(performance.now() - t0)} ms · 返回 ${count} 个模型`;
    } catch (err) {
      testResultEl.className = "provider-test-result err";
      testResultEl.textContent = `连接失败 · ${err?.message || err}`;
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = "测试连接";
    }
  });
  actionsLeft.append(testBtn);
  formActions.append(actionsLeft);

  if (!isCreate) {
    const actionsRight = el("div", "settings-row-actions");
    if (provider.builtin) {
      actionsRight.append(makeBtn("ui-btn small", "恢复默认", async () => {
        try {
          await api(`/api/models/providers/${encodeURIComponent(provider.id)}`, { method: "DELETE" });
          showToast(`已恢复 ${provider.displayName} 默认配置`);
          await ui.refreshModels();
          await ui.refreshState();
          renderModelsTab(titleEl, subEl, body, ui);
        } catch (err) {
          showToast(`恢复失败: ${err?.message || err}`, "error");
        }
      }));
    } else if (deleteConfirmId === provider.id) {
      actionsRight.append(
        makeBtn("ui-btn small danger", "确认删除", async () => {
          try {
            await api(`/api/models/providers/${encodeURIComponent(provider.id)}`, { method: "DELETE" });
            showToast(`已删除 ${provider.displayName}`);
            discoverStateByKey.delete(provider.id);
            await ui.refreshModels();
            await ui.refreshState();
            backToOverview();
          } catch (err) {
            showToast(`删除失败: ${err?.message || err}`, "error");
          }
        }),
        makeBtn("ui-btn small", "取消", () => {
          deleteConfirmId = null;
          renderModelsTab(titleEl, subEl, body, ui);
        })
      );
    } else {
      actionsRight.append(makeBtn("ui-btn small danger", "删除", () => {
        deleteConfirmId = provider.id;
        renderModelsTab(titleEl, subEl, body, ui);
      }));
    }
    formActions.append(actionsRight);
  }

  formBody.append(formActions, testResultEl);
  formCard.append(formBody);
  body.append(makeSection("连接配置", formCard));

  // ── 区块 2：已配置模型 ──
  const currentModels = isCreate
    ? draftModels.map((m) => ({
        presetId: `draft/${m.id}`,
        providerId: "",
        modelId: m.id,
        displayName: m.displayName || m.id,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        active: false,
        presetEntry: null,
        rawModel: m
      }))
    : resolveProviderModels(provider, state.models ?? [], state.activeProvider ?? null);

  const persistModels = async (nextModels, toastMsg) => {
    if (isCreate) {
      draftModels = nextModels;
      renderModelsTab(titleEl, subEl, body, ui);
      return;
    }
    try {
      await post("/api/models/providers", {
        provider: toProviderPayload(provider, nextModels)
      });
      if (toastMsg) showToast(toastMsg);
      await ui.refreshModels();
      await ui.refreshState();
      renderModelsTab(titleEl, subEl, body, ui);
    } catch (err) {
      showToast(`更新模型失败: ${err?.message || err}`, "error");
    }
  };

  const cfgCard = el("div", "settings-card-list");
  if (currentModels.length === 0) {
    cfgCard.append(el("div", "settings-empty", "暂无模型，可在下方添加或从远端获取"));
  } else {
    currentModels.forEach((m, idx) => {
      const row = el("div", "provider-cfg-model-row");
      const cap = formatModelCapacity(m.contextWindow, m.maxOutputTokens);
      if (cap) row.title = cap;

      const left = el("div", "provider-cfg-model-info");
      const titleLine = el("div", "settings-row-title-line");
      titleLine.append(el("span", "provider-model-name", m.displayName));
      if (m.active) titleLine.append(el("span", "provider-active-chip", "当前"));
      left.append(titleLine, el("div", "provider-model-id", m.modelId));

      const acts = el("div", "settings-row-actions");
      if (!isCreate && !m.active && provider.hasApiKey) {
        acts.append(makeBtn("ui-btn small", "设为当前", async () => {
          const entry = m.presetEntry ?? { id: m.presetId, model: m.modelId, active: false };
          await ui.selectModelAndThinking(entry, undefined);
          renderModelsTab(titleEl, subEl, body, ui);
        }));
      }
      const upBtn = makeBtn("ui-btn small", "↑", async () => {
        const list = currentModels.map((x) => x.rawModel ?? { id: x.modelId });
        const tmp = list[idx - 1];
        list[idx - 1] = list[idx];
        list[idx] = tmp;
        await persistModels(list);
      }, "上移");
      upBtn.disabled = idx === 0;
      const downBtn = makeBtn("ui-btn small", "↓", async () => {
        const list = currentModels.map((x) => x.rawModel ?? { id: x.modelId });
        const tmp = list[idx + 1];
        list[idx + 1] = list[idx];
        list[idx] = tmp;
        await persistModels(list);
      }, "下移");
      downBtn.disabled = idx === currentModels.length - 1;
      const rmBtn = makeBtn("ui-btn small danger", "移除", async () => {
        const list = currentModels
          .filter((_, i) => i !== idx)
          .map((x) => x.rawModel ?? { id: x.modelId });
        await persistModels(list, `已移除 ${m.modelId}`);
      });
      if (!isCreate && currentModels.length <= 1) {
        rmBtn.disabled = true;
        rmBtn.title = "至少保留 1 个模型";
      }
      acts.append(upBtn, downBtn, rmBtn);
      row.append(left, acts);
      cfgCard.append(row);
    });
  }

  const addRow = el("div", "provider-add-model-row");
  const addIdInput = document.createElement("input");
  addIdInput.type = "text";
  addIdInput.className = "ui-input";
  addIdInput.autocomplete = "off";
  addIdInput.placeholder = "模型 ID";
  const addNameInput = document.createElement("input");
  addNameInput.type = "text";
  addNameInput.className = "ui-input";
  addNameInput.autocomplete = "off";
  addNameInput.placeholder = "显示名称（可选）";
  const addBtn = makeBtn("ui-btn small", "添加", async () => {
    const mid = addIdInput.value.trim();
    if (!mid) { showToast("请输入模型 ID", "error"); return; }
    if (currentModels.some((m) => m.modelId === mid)) {
      showToast(`模型 '${mid}' 已存在`, "error");
      return;
    }
    const nextList = [
      ...currentModels.map((x) => x.rawModel ?? { id: x.modelId }),
      { id: mid, ...(addNameInput.value.trim() ? { displayName: addNameInput.value.trim() } : {}) }
    ];
    await persistModels(nextList, `已添加 ${mid}`);
  });
  addRow.append(addIdInput, addNameInput, addBtn);
  cfgCard.append(addRow);
  body.append(makeSection(`已配置模型（${currentModels.length}）`, cfgCard));

  // ── 区块 3：获取远端模型 ──
  const discCard = el("div", "settings-card-list");
  const discToolbar = el("div", "provider-discover-toolbar");
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "ui-input";
  searchInput.autocomplete = "off";
  searchInput.placeholder = "筛选模型…";
  searchInput.value = discState.query;

  const discBodyWrap = el("div", "provider-discover-body");

  const renderDiscoverList = () => {
    discBodyWrap.replaceChildren();
    if (discState.loading) {
      discBodyWrap.append(el("div", "settings-empty", "正在获取模型…"));
      return;
    }
    if (discState.error) {
      discBodyWrap.append(el("div", "provider-discover-msg err", discState.error));
      return;
    }
    if (discState.models === null) {
      discBodyWrap.append(el("div", "settings-empty", "点击获取模型探测远端可用列表"));
      return;
    }
    if (discState.models.length === 0) {
      discBodyWrap.append(el("div", "settings-empty", "远端未返回可用模型"));
      return;
    }

    const q = discState.query.trim().toLowerCase();
    const visible = q
      ? discState.models.filter((m) =>
          String(m.id || "").toLowerCase().includes(q) ||
          String(m.name || "").toLowerCase().includes(q)
        )
      : discState.models;

    const existingIds = new Set(currentModels.map((m) => m.modelId));
    const bar = el("div", "provider-discover-bar");
    bar.append(el("span", "settings-meta-text", `${visible.length} / ${discState.models.length} · 已选 ${discState.selectedIds.size}`));
    const barActs = el("div", "settings-row-actions");
    barActs.append(
      makeBtn("ui-btn small", "全选", () => {
        for (const m of visible) discState.selectedIds.add(m.id);
        renderDiscoverList();
      }),
      makeBtn("ui-btn small", "清空", () => {
        discState.selectedIds.clear();
        renderDiscoverList();
      }),
      makeBtn("ui-btn primary small", "同步选中", async () => {
        const discoveredById = new Map(discState.models.map((m) => [m.id, m]));
        const nextList = [];
        for (const id of discState.selectedIds) {
          const dm = discoveredById.get(id);
          if (!dm) continue;
          const prev = currentModels.find((x) => x.modelId === id)?.rawModel;
          nextList.push(prev ?? {
            id,
            ...(dm.name && dm.name !== id ? { displayName: dm.name } : {}),
            ...(dm.contextWindow !== undefined ? { contextWindow: dm.contextWindow } : {}),
            ...(dm.maxOutputTokens !== undefined ? { maxOutputTokens: dm.maxOutputTokens } : {})
          });
        }
        for (const m of currentModels) {
          if (!discoveredById.has(m.modelId)) {
            nextList.push(m.rawModel ?? { id: m.modelId });
          }
        }
        if (!isCreate && nextList.length === 0 && currentModels.length > 0) {
          showToast("至少保留 1 个模型", "error");
          return;
        }
        await persistModels(nextList, `已同步 ${nextList.length} 个模型`);
      })
    );
    bar.append(barActs);
    discBodyWrap.append(bar);

    const scrollList = el("div", "provider-discover-list");
    if (visible.length === 0) {
      scrollList.append(el("div", "settings-empty", "无匹配模型"));
    } else {
      for (const m of visible) {
        const row = el("label", `provider-discover-row${discState.selectedIds.has(m.id) ? " checked" : ""}`);
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.className = "settings-checkbox";
        chk.checked = discState.selectedIds.has(m.id);
        chk.addEventListener("change", () => {
          if (chk.checked) discState.selectedIds.add(m.id);
          else discState.selectedIds.delete(m.id);
          row.classList.toggle("checked", chk.checked);
          const metaEl = bar.querySelector(".settings-meta-text");
          if (metaEl) metaEl.textContent = `${visible.length} / ${discState.models.length} · 已选 ${discState.selectedIds.size}`;
        });
        const info = el("div", "provider-cfg-model-info");
        const titleLine = el("div", "settings-row-title-line");
        titleLine.append(el("span", "provider-model-name", m.id));
        if (m.name && m.name !== m.id) titleLine.append(el("span", "settings-row-desc", m.name));
        info.append(titleLine);
        const right = el("div", "settings-row-actions");
        if (existingIds.has(m.id)) right.append(el("span", "settings-meta-text", "已配置"));
        row.append(chk, info, right);
        scrollList.append(row);
      }
    }
    discBodyWrap.append(scrollList);
  };

  searchInput.addEventListener("input", () => {
    discState.query = searchInput.value;
    renderDiscoverList();
  });

  const fetchBtn = makeBtn("ui-btn small", discState.models ? "重新获取" : "获取模型", async () => {
    const baseUrl = urlInput.value.trim();
    if (!baseUrl) { showToast("请先填写 Base URL", "error"); return; }
    discState.loading = true;
    discState.error = "";
    fetchBtn.disabled = true;
    renderDiscoverList();
    try {
      const typedKey = keyInput.value.trim();
      const res = await post("/api/models/discover", {
        ...(!isCreate ? { providerId: provider.id } : {}),
        baseUrl,
        api: apiSelect.value,
        ...(typedKey ? { apiKey: typedKey } : {})
      });
      const fetched = Array.isArray(res.models) ? res.models : [];
      discState.models = fetched;
      const existingIds = new Set(currentModels.map((m) => m.modelId));
      discState.selectedIds = new Set(fetched.filter((m) => existingIds.has(m.id)).map((m) => m.id));
      fetchBtn.textContent = "重新获取";
    } catch (err) {
      discState.error = err?.message || String(err);
    } finally {
      discState.loading = false;
      fetchBtn.disabled = false;
      renderDiscoverList();
    }
  });

  discToolbar.append(searchInput, fetchBtn);
  discCard.append(discToolbar, discBodyWrap);
  renderDiscoverList();
  body.append(makeSection("获取远端模型", discCard));
}

export function renderModelsTab(titleEl, subEl, body, ui) {
  if (activeSubview) {
    renderProviderSubview(titleEl, subEl, body, ui);
    return;
  }
  renderModelsOverview(titleEl, subEl, body, ui);
}
