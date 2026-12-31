/**
 * LinCode Web UI - 模型与思考强度级联弹层 (model-popup.js)
 */

import {
  buildThinkingSliderStops,
  formatModelDisplayName,
  formatThinkingLabel,
  getDefaultThinkingLevel,
  resolveComposerModelDisplay,
  resolveEffectiveThinkingLevel
} from "./formatters.js";
import { $, el, makeSvgPaths, showToast } from "./markdown.js";
import { openApiKeyModal, openModelsModal } from "./modals.js";
import { openSettingsModal } from "./settings-panel.js";
import { post, state } from "./state.js";

const hooks = {
  onRefreshModels: async () => {},
  onRefreshState: async () => {},
  onRenderHeaderAndMeta: () => {},
  onCloseOtherPopups: () => {}
};

export function configureModelPopup(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

export function getModelPopupMode() {
  return modelPopupMode;
}

let modelPopupMode = null;

export function closeModelPopup() {
  modelPopupMode = null;
  const popup = $("model-popup");
  if (!popup) return;
  popup.classList.add("hidden");
  popup.style.left = "";
  popup.replaceChildren();
}

export async function selectModelAndThinking(entry, level) {
  closeModelPopup();
  try {
    if (!entry.active) {
      await post("/api/models/switch", { presetId: entry.id });
    }
    if (level !== undefined) {
      await post("/api/models/thinking", { level });
    }
    await hooks.onRefreshModels();
    await hooks.onRefreshState();
    const lvLabel = level !== undefined ? ` · ${formatThinkingLabel(level).text}` : "";
    showToast(`已切换为 ${formatModelDisplayName(entry.model)}${lvLabel}`);
  } catch (err) {
    showToast(`切换失败: ${err?.message || err}`, "error");
  }
}

export function renderModelPopup() {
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
    const stops = buildThinkingSliderStops(supported);
    const defaultLevel = getDefaultThinkingLevel(supported);
    const defaultIdx = Math.max(0, defaultLevel ? stops.indexOf(defaultLevel) : 0);
    const effectiveLevel = resolveEffectiveThinkingLevel(state.currentModel?.thinkingLevel, supported);
    let curIdx = Math.max(0, effectiveLevel ? stops.indexOf(effectiveLevel) : defaultIdx);

    const card = el("div", "thinking-slider-card");

    const head = el("div", "thinking-slider-head");
    const spacer = el("span", "thinking-head-spacer");
    spacer.setAttribute("aria-hidden", "true");
    const valueText = el("span", "thinking-slider-value", formatThinkingLabel(stops[curIdx]).text);
    const resetBtn = el("button", "icon-btn small thinking-reset-btn");
    resetBtn.type = "button";
    resetBtn.title = `恢复默认 (${formatThinkingLabel(defaultLevel).text})`;
    resetBtn.setAttribute("aria-label", resetBtn.title);
    resetBtn.append(makeSvgPaths(["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"], 13));
    head.append(spacer, valueText, resetBtn);
    card.append(head);

    const modelName = resolveComposerModelDisplay(state.currentModel).label;
    const modelLink = el("button", "thinking-model-link", modelName);
    modelLink.type = "button";
    modelLink.title = "点击切换模型";
    modelLink.addEventListener("click", (ev) => {
      ev.stopPropagation();
      modelPopupMode = "models";
      renderModelPopup();
    });
    card.append(modelLink);

    const sliderWrap = el("div", "thinking-slider-wrap");
    const track = el("div", "thinking-slider-track");
    const fill = el("div", "thinking-slider-fill");
    const dotsLayer = el("div", "thinking-slider-dots");
    for (let i = 0; i < stops.length; i++) {
      const dot = el("span", "thinking-slider-dot");
      const r = stops.length > 1 ? i / (stops.length - 1) : 0;
      dot.style.left = `calc(14px + (100% - 28px) * ${r})`;
      dotsLayer.append(dot);
    }
    const thumb = el("div", "thinking-slider-thumb");
    track.append(fill, dotsLayer, thumb);

    const range = document.createElement("input");
    range.type = "range";
    range.className = "thinking-slider-input";
    range.min = "0";
    range.max = String(Math.max(0, stops.length - 1));
    range.step = "1";
    range.value = String(curIdx);
    range.setAttribute("aria-label", "思考强度");

    const syncSliderVisual = (idx) => {
      const ratio = stops.length > 1 ? idx / (stops.length - 1) : 0;
      sliderWrap.style.setProperty("--ratio", String(ratio));
      sliderWrap.dataset.atZero = idx === 0 ? "1" : "0";
      const lv = stops[idx];
      valueText.textContent = formatThinkingLabel(lv).text;
      resetBtn.disabled = lv === defaultLevel;
      range.value = String(idx);
    };
    syncSliderVisual(curIdx);

    const applyThinkingLevel = async (nextLv, fallbackIdx) => {
      const prevLv = state.currentModel?.thinkingLevel ?? null;
      if (state.currentModel) state.currentModel.thinkingLevel = nextLv;
      hooks.onRenderHeaderAndMeta();
      try {
        await post("/api/models/thinking", { level: nextLv });
        await hooks.onRefreshModels();
        await hooks.onRefreshState();
      } catch (err) {
        if (state.currentModel) state.currentModel.thinkingLevel = prevLv;
        hooks.onRenderHeaderAndMeta();
        syncSliderVisual(fallbackIdx);
        showToast(`设置失败: ${err?.message || err}`, "error");
      }
    };

    range.addEventListener("input", () => {
      const nextIdx = Math.max(0, Math.min(stops.length - 1, Number(range.value) || 0));
      syncSliderVisual(nextIdx);
    });
    range.addEventListener("change", () => {
      const nextIdx = Math.max(0, Math.min(stops.length - 1, Number(range.value) || 0));
      const nextLv = stops[nextIdx];
      const prevIdx = curIdx;
      curIdx = nextIdx;
      void applyThinkingLevel(nextLv, prevIdx);
    });
    resetBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!defaultLevel || stops[curIdx] === defaultLevel) return;
      const prevIdx = curIdx;
      curIdx = defaultIdx;
      syncSliderVisual(defaultIdx);
      void applyThinkingLevel(defaultLevel, prevIdx);
    });

    sliderWrap.append(track, range);
    card.append(sliderWrap);
    popup.append(card);
    return;
  }

  // 纯点击单列模型列表（无悬停级联子菜单）
  popup.style.left = "";
  const configuredModels = (state.models ?? []).filter((m) => m.configured || m.active);
  const main = el("div", "model-popup-main");

  const head = el("div", "model-popup-head");
  head.append(el("span", "", "选择模型"));
  const refreshBtn = el("button", "icon-btn small");
  refreshBtn.type = "button";
  refreshBtn.title = "刷新模型列表";
  refreshBtn.append(makeSvgPaths(["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"], 13));
  refreshBtn.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    await hooks.onRefreshModels();
    renderModelPopup();
  });
  head.append(refreshBtn);
  main.append(head);

  if (configuredModels.length === 0) {
    main.append(el("div", "model-popup-empty", "暂无已配置模型"));
  } else {
    const list = el("div", "model-popup-list");
    const groups = new Map();
    for (const entry of configuredModels) {
      const groupKey = entry.providerLabel || entry.providerKind || "其他提供商";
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
        const row = el("button", `model-opt${entry.active ? " active" : ""}`);
        row.type = "button";
        const left = el("div", "model-opt-left");
        left.append(el("span", "model-opt-name", formatModelDisplayName(entry.model)));
        row.append(left);
        if (entry.active) {
          const right = el("div", "model-opt-right");
          right.append(el("span", "model-opt-check", "✓"));
          row.append(right);
        }
        row.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const defaultLv = Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.length > 0
            ? getDefaultThinkingLevel(entry.thinkingLevels)
            : undefined;
          void selectModelAndThinking(entry, defaultLv);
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
  foot.textContent = "管理模型与提供商";
  foot.addEventListener("click", (ev) => {
    ev.stopPropagation();
    closeModelPopup();
    openSettingsModal("models");
  });
  main.append(foot);

  popup.append(main);
}

export async function handleModelButtonClick() {
  if (modelPopupMode === "models") {
    closeModelPopup();
    return;
  }
  if (modelPopupMode === "thinking") {
    modelPopupMode = "models";
    renderModelPopup();
    return;
  }
  hooks.onCloseOtherPopups();
  await hooks.onRefreshModels();
  const supported = state.currentModel?.supportedThinkingLevels ?? [];
  const display = resolveComposerModelDisplay(state.currentModel);
  modelPopupMode = display.configured && supported.length > 0 ? "thinking" : "models";
  renderModelPopup();
}

export async function toggleModelPopup(mode) {
  if (modelPopupMode === mode) {
    closeModelPopup();
    return;
  }
  hooks.onCloseOtherPopups();
  await hooks.onRefreshModels();
  modelPopupMode = mode;
  renderModelPopup();
}
