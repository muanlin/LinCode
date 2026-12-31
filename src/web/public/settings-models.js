/**
 * LinCode Desktop Embedded UI - 设置面板「模型」配置页 (settings-models.js)
 * 两层平铺架构：主页（默认模型 + 提供商与已配置模型直铺）→ 提供商配置/添加子页。
 * 全部通过 DOM API 安全渲染，零折叠隐藏。
 */

import {
  buildThinkingSliderStops,
  formatApiKeyStatus,
  formatModelCapacity,
  formatProtocolLabel,
  formatThinkingLabel,
  formatTokenCapacity,
  resolveEffectiveThinkingLevel,
  resolveProviderModels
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
  const { makeBtn, makeRow, makeSection, makeSeg } = ui;
  titleEl.textContent = "模型";
  subEl.textContent = "";
  body.replaceChildren();
  body.scrollTop = 0;

  const providers = state.modelProviders ?? [];
  const allPresets = state.models ?? [];
  const activeSelection = state.activeProvider ?? null;

  // ── 区块 1：当前默认模型 ──
  const defaultCard = el("div", "settings-card-list");
  const selectableGroups = [];
  let activePresetId = "";

  for (const p of providers) {
    const pModels = resolveProviderModels(p, allPresets, activeSelection);
    if (!p.hasApiKey || pModels.length === 0) continue;
    for (const m of pModels) {
      if (m.active) activePresetId = m.presetId;
    }
    selectableGroups.push({ provider: p, models: pModels });
  }

  let defaultRight;
  if (selectableGroups.length > 0) {
    const sel = document.createElement("select");
    sel.className = "settings-select model-default-select";
    for (const grp of selectableGroups) {
      const og = document.createElement("optgroup");
      og.label = grp.provider.displayName;
      for (const m of grp.models) {
        const opt = document.createElement("option");
        opt.value = m.presetId;
        opt.textContent = m.displayName;
        if (m.presetId === activePresetId) opt.selected = true;
        og.append(opt);
      }
      sel.append(og);
    }
    sel.addEventListener("change", async () => {
      const targetId = sel.value;
      const entry = allPresets.find((e) => e.id === targetId) ?? {
        id: targetId,
        model: targetId.split("/").slice(1).join("/") || targetId,
        active: false
      };
      await ui.selectModelAndThinking(entry, undefined);
      renderModelsTab(titleEl, subEl, body, ui);
    });
    defaultRight = sel;
  } else {
    defaultRight = el("span", "settings-pill", "请先配置 API Key");
  }
  defaultCard.append(makeRow("默认模型", "新建会话与当前对话使用的主模型", defaultRight));

  const supportedThinking = state.currentModel?.supportedThinkingLevels ?? [];
  if (supportedThinking.length > 0) {
    const stops = buildThinkingSliderStops(supportedThinking);
    const effective = resolveEffectiveThinkingLevel(state.currentModel?.thinkingLevel, supportedThinking);
    const seg = makeSeg(
      stops.map((lv) => ({ id: lv, label: formatThinkingLabel(lv).text })),
      effective,
      async (lv) => {
        try {
          await post("/api/models/thinking", { level: lv });
          await ui.refreshModels();
          await ui.refreshState();
          renderModelsTab(titleEl, subEl, body, ui);
        } catch (err) {
          showToast(`设置失败: ${err?.message || err}`, "error");
        }
      }
    );
    defaultCard.append(makeRow("思考强度", "控制当前模型的推理深度", seg));
  }
  body.append(makeSection("当前默认模型", defaultCard));

  // ── 区块 2：提供商与模型 ──
  const provSec = el("div", "settings-section");
  const secHead = el("div", "provider-sec-head");
  secHead.append(
    el("div", "settings-sec-title", `提供商与模型（${providers.length}）`),
    makeBtn("ui-btn primary small", "添加提供商", () => {
      openProviderSubview(null);
      renderModelsTab(titleEl, subEl, body, ui);
    })
  );
  provSec.append(secHead);

  const listWrap = el("div", "provider-list");
  if (providers.length === 0) {
    const emptyCard = el("div", "settings-card-list");
    emptyCard.append(el("div", "settings-empty", "当前配置未启用模型管理器，暂无可用提供商"));
    listWrap.append(emptyCard);
  }

  for (const p of providers) {
    const pModels = resolveProviderModels(p, allPresets, activeSelection);
    const keyInfo = formatApiKeyStatus(p);
    const card = el("div", `provider-overview-card${p.active ? " is-active" : ""}`);

    const top = el("div", "provider-card-top");
    const topLeft = el("div", "provider-head-left");
    topLeft.append(el("span", "provider-name", p.displayName));
    if (!p.builtin) topLeft.append(el("span", "provider-tag", "自定义"));
    if (p.active) topLeft.append(el("span", "provider-active-chip", "当前"));
    const pillText = p.hasApiKey && p.maskedApiKey ? `${keyInfo.text} · ${p.maskedApiKey}` : keyInfo.text;
    topLeft.append(el("span", `settings-pill${keyInfo.tone ? ` ${keyInfo.tone}` : ""}`, pillText));

    const manageBtn = makeBtn("ui-btn small", "管理配置", () => {
      openProviderSubview(p.id);
      renderModelsTab(titleEl, subEl, body, ui);
    });
    top.append(topLeft, manageBtn);

    const meta = el("div", "provider-card-meta", `${formatProtocolLabel(p.api)} · ${p.baseUrl} · ${pModels.length} 个模型`);
    card.append(top, meta);

    if (pModels.length === 0) {
      card.append(el("div", "provider-model-empty", "暂无已配置模型，点击「管理配置」获取或添加"));
    } else {
      const chips = el("div", "provider-chip-list");
      for (const m of pModels) {
        const chip = makeBtn(`provider-model-chip${m.active ? " active" : ""}`, "", async () => {
          if (!p.hasApiKey) {
            showToast(`请先配置 ${p.displayName} 的 API Key`);
            openProviderSubview(p.id);
            renderModelsTab(titleEl, subEl, body, ui);
            return;
          }
          if (m.active) return;
          const entry = m.presetEntry ?? { id: m.presetId, model: m.modelId, active: false };
          await ui.selectModelAndThinking(entry, undefined);
          renderModelsTab(titleEl, subEl, body, ui);
        }, m.description || m.modelId);
        chip.append(el("span", "chip-name", m.displayName));
        const cap = formatTokenCapacity(m.contextWindow);
        if (cap) chip.append(el("span", "chip-cap", cap));
        chips.append(chip);
      }
      card.append(chips);
    }

    listWrap.append(card);
  }
  provSec.append(listWrap);
  body.append(provSec);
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

  titleEl.textContent = isCreate ? "添加提供商" : `配置 · ${provider.displayName}`;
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

  // ── 区块 1：连接与鉴权 ──
  const formCard = el("div", "settings-card-list");
  const formBody = el("div", "provider-subview-form");

  const grid = el("div", "provider-form-grid");
  const idInput = document.createElement("input");
  idInput.type = "text";
  idInput.className = "ui-input provider-full-input";
  idInput.autocomplete = "off";
  idInput.placeholder = "例如 my-gateway";
  idInput.value = provider?.id ?? "";
  idInput.readOnly = !isCreate;

  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.className = "ui-input provider-full-input";
  nameInput.autocomplete = "off";
  nameInput.placeholder = "例如 自建网关";
  nameInput.value = provider?.displayName ?? "";

  const apiSelect = makeSelect([
    { value: "openai-completions", label: "OpenAI 兼容 (openai-completions)" },
    { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
    { value: "google-generative-ai", label: "Gemini API (google-generative-ai)" }
  ], provider?.api ?? "openai-completions");

  const thinkingSelect = makeSelect([
    { value: "none", label: "默认 / 自动推导 (none)" },
    { value: "toggle", label: "开关模式 (toggle)" },
    { value: "deepseek-effort", label: "多档强度 (deepseek-effort)" }
  ], provider?.thinkingStyle ?? "none");

  grid.append(
    makeLabeledField("Provider ID", idInput, isCreate ? "小写字母开头，仅含小写字母、数字与连字符" : ""),
    makeLabeledField("显示名称", nameInput),
    makeLabeledField("API 协议", apiSelect),
    makeLabeledField("思考参数透传", thinkingSelect)
  );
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
  const keyInfo = provider ? formatApiKeyStatus(provider) : null;
  keyInput.placeholder = provider?.hasApiKey
    ? (provider.maskedApiKey ? `当前已配置 ${provider.maskedApiKey}，留空保留` : "已配置密钥，留空保留")
    : (provider?.apiKeyEnv ? `输入 ${provider.apiKeyEnv}…` : "输入 API Key（留空则使用环境变量）");

  const keyField = el("div", "provider-form-field");
  const keyLabelRow = el("div", "provider-models-head");
  const keyLabelText = provider?.apiKeyEnv ? `API Key (${provider.apiKeyEnv})` : "API Key";
  keyLabelRow.append(el("label", "provider-field-label", keyLabelText));
  if (keyInfo) {
    keyLabelRow.append(el("span", `settings-pill${keyInfo.tone ? ` ${keyInfo.tone}` : ""}`, keyInfo.text));
  }
  const keyRow = el("div", "provider-key-row");
  keyRow.append(keyInput);

  if (!isCreate) {
    const saveKeyBtn = makeBtn("ui-btn primary small", "保存密钥", async () => {
      const val = keyInput.value.trim();
      if (!val) { showToast("请先输入 API 密钥", "error"); return; }
      saveKeyBtn.disabled = true;
      try {
        if (provider.apiKeyEnv) {
          await post("/api/models/key", { envName: provider.apiKeyEnv, apiKey: val });
        } else {
          await post("/api/models/providers", { provider: toProviderPayload(provider), apiKey: val });
        }
        keyInput.value = "";
        showToast(`已保存 ${provider.displayName} API 密钥`);
        await ui.refreshModels();
        await ui.refreshState();
        renderModelsTab(titleEl, subEl, body, ui);
      } catch (err) {
        showToast(`保存失败: ${err?.message || err}`, "error");
      } finally {
        saveKeyBtn.disabled = false;
      }
    });
    keyRow.append(saveKeyBtn);
    if (provider.apiKeySource === "stored") {
      keyRow.append(makeBtn("ui-btn small danger", "清除密钥", async () => {
        try {
          await post("/api/models/providers", { provider: toProviderPayload(provider), clearApiKey: true });
          showToast(`已清除 ${provider.displayName} 已保存密钥`);
          await ui.refreshModels();
          await ui.refreshState();
          renderModelsTab(titleEl, subEl, body, ui);
        } catch (err) {
          showToast(`清除失败: ${err?.message || err}`, "error");
        }
      }));
    }
  }
  keyField.append(keyLabelRow, keyRow);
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
    const createBtn = makeBtn("ui-btn primary small", "创建提供商", async () => {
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
        showToast(`已创建提供商 ${res.provider?.displayName ?? payload.id}`);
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
    const saveConnBtn = makeBtn("ui-btn primary small", "保存连接配置", async () => {
      const payload = buildDraftPayload(provider.models);
      if (!payload.baseUrl) { showToast("Base URL 不能为空", "error"); return; }
      saveConnBtn.disabled = true;
      try {
        await post("/api/models/providers", {
          provider: payload,
          ...(keyInput.value.trim() ? { apiKey: keyInput.value.trim() } : {})
        });
        keyInput.value = "";
        showToast(`已保存 ${payload.displayName} 配置`);
        await ui.refreshModels();
        await ui.refreshState();
        renderModelsTab(titleEl, subEl, body, ui);
      } catch (err) {
        showToast(`保存失败: ${err?.message || err}`, "error");
      } finally {
        saveConnBtn.disabled = false;
      }
    });
    actionsLeft.append(saveConnBtn);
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
      testResultEl.textContent = `连接成功 · ${Math.round(performance.now() - t0)} ms · 返回 ${count} 个可用模型`;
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
      actionsRight.append(makeBtn("ui-btn small", "恢复内置默认", async () => {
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
            showToast(`已删除提供商 ${provider.displayName}`);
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
      actionsRight.append(makeBtn("ui-btn small danger", "删除提供商", () => {
        deleteConfirmId = provider.id;
        renderModelsTab(titleEl, subEl, body, ui);
      }));
    }
    formActions.append(actionsRight);
  }

  formBody.append(formActions, testResultEl);
  formCard.append(formBody);
  body.append(makeSection("连接与鉴权", formCard));

  // ── 区块 2：当前已配置模型 ──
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
      showToast(`更新模型列表失败: ${err?.message || err}`, "error");
    }
  };

  const cfgCard = el("div", "settings-card-list");
  if (currentModels.length === 0) {
    cfgCard.append(el("div", "settings-empty", "暂无已配置模型，可在下方手动添加或从远端获取"));
  } else {
    currentModels.forEach((m, idx) => {
      const row = el("div", "provider-cfg-model-row");
      const left = el("div", "provider-cfg-model-info");
      const titleLine = el("div", "settings-row-title-line");
      titleLine.append(el("span", "provider-model-name", m.displayName));
      if (m.active) titleLine.append(el("span", "provider-active-chip", "当前"));
      const cap = formatModelCapacity(m.contextWindow, m.maxOutputTokens);
      if (cap) titleLine.append(el("span", "settings-pill", cap));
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
        rmBtn.title = "已有模型列表至少保留 1 个模型";
      }
      acts.append(upBtn, downBtn, rmBtn);
      row.append(left, acts);
      cfgCard.append(row);
    });
  }

  // 手动添加模型单行表单
  const addRow = el("div", "provider-add-model-row");
  const addIdInput = document.createElement("input");
  addIdInput.type = "text";
  addIdInput.className = "ui-input";
  addIdInput.autocomplete = "off";
  addIdInput.placeholder = "手动输入模型 ID…";
  const addNameInput = document.createElement("input");
  addNameInput.type = "text";
  addNameInput.className = "ui-input";
  addNameInput.autocomplete = "off";
  addNameInput.placeholder = "显示名称（可选）";
  const addBtn = makeBtn("ui-btn small", "添加模型", async () => {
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
  body.append(makeSection(`当前已配置模型（${currentModels.length}）`, cfgCard));

  // ── 区块 3：远端可用模型 ──
  const discCard = el("div", "settings-card-list");
  const discToolbar = el("div", "provider-discover-toolbar");
  const searchInput = document.createElement("input");
  searchInput.type = "search";
  searchInput.className = "ui-input";
  searchInput.autocomplete = "off";
  searchInput.placeholder = "按模型 ID 或名称筛选…";
  searchInput.value = discState.query;

  const discBodyWrap = el("div", "provider-discover-body");

  const renderDiscoverList = () => {
    discBodyWrap.replaceChildren();
    if (discState.loading) {
      discBodyWrap.append(el("div", "settings-empty", "正在从远端获取可用模型…"));
      return;
    }
    if (discState.error) {
      const errBox = el("div", "provider-discover-msg err", discState.error);
      discBodyWrap.append(errBox);
      return;
    }
    if (discState.models === null) {
      discBodyWrap.append(el("div", "settings-empty", "点击「获取可用模型」以探测当前端点支持的模型列表"));
      return;
    }
    if (discState.models.length === 0) {
      discBodyWrap.append(el("div", "settings-empty", "远端端点未返回任何可用模型"));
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
    bar.append(el("span", "settings-meta-text", `显示 ${visible.length} / 共 ${discState.models.length} 个 · 已选 ${discState.selectedIds.size} 个`));
    const barActs = el("div", "settings-row-actions");
    barActs.append(
      makeBtn("ui-btn small", "全选可见", () => {
        for (const m of visible) discState.selectedIds.add(m.id);
        renderDiscoverList();
      }),
      makeBtn("ui-btn small", "清空选择", () => {
        discState.selectedIds.clear();
        renderDiscoverList();
      }),
      makeBtn("ui-btn primary small", "同步选中模型", async () => {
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
        // 保留远端结果中未出现的既有模型，避免误删用户手添模型
        for (const m of currentModels) {
          if (!discoveredById.has(m.modelId)) {
            nextList.push(m.rawModel ?? { id: m.modelId });
          }
        }
        if (!isCreate && nextList.length === 0 && currentModels.length > 0) {
          showToast("已有模型列表不能清空为 0 个", "error");
          return;
        }
        await persistModels(nextList, `已同步 ${nextList.length} 个模型`);
      })
    );
    bar.append(barActs);
    discBodyWrap.append(bar);

    const scrollList = el("div", "provider-discover-list");
    if (visible.length === 0) {
      scrollList.append(el("div", "settings-empty", "没有匹配筛选条件的模型"));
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
          if (metaEl) metaEl.textContent = `显示 ${visible.length} / 共 ${discState.models.length} 个 · 已选 ${discState.selectedIds.size} 个`;
        });
        const info = el("div", "provider-cfg-model-info");
        const titleLine = el("div", "settings-row-title-line");
        titleLine.append(el("span", "provider-model-name", m.id));
        if (m.name && m.name !== m.id) titleLine.append(el("span", "settings-row-desc", m.name));
        info.append(titleLine);
        const right = el("div", "settings-row-actions");
        const cap = formatModelCapacity(m.contextWindow, m.maxOutputTokens);
        if (cap) right.append(el("span", "settings-meta-text", cap));
        if (existingIds.has(m.id)) right.append(el("span", "settings-pill ok", "已配置"));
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

  const fetchBtn = makeBtn("ui-btn small", discState.models ? "重新获取" : "获取可用模型", async () => {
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
  body.append(makeSection("远端可用模型", discCard));
}

export function renderModelsTab(titleEl, subEl, body, ui) {
  if (activeSubview) {
    renderProviderSubview(titleEl, subEl, body, ui);
    return;
  }
  renderModelsOverview(titleEl, subEl, body, ui);
}
