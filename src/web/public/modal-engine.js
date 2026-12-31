/**
 * LinCode Web UI 居中模态弹窗通用引擎（DialogModal）
 */

import { filterModalItems } from "./formatters.js";
import { $, el, renderDiffLinesInto } from "./markdown.js";
import { state } from "./state.js";

export function openModal(spec, pushHistory = false) {
  // 打开模态框时自动收起设置窗口与浮层菜单，避免背景残留重叠
  $("settings-modal")?.classList.add("hidden");
  state.permOpen = false;
  state.slashOpen = false;
  $("perm-popup")?.classList.add("hidden");
  $("slash-popup")?.classList.add("hidden");
  if (pushHistory && state.modal) {
    state.modalStack.push(state.modal);
  } else if (!pushHistory) {
    state.modalStack = [];
  }
  state.modal = spec;
  state.modalSelectedIdx = 0;
  state.modalSearch = "";
  renderModal();
}

export function closeModal(popBack = false) {
  const prev = state.modal;
  if (popBack && state.modalStack.length > 0) {
    prev?.onClose?.();
    state.modal = state.modalStack.pop();
    state.modalSelectedIdx = 0;
    state.modalSearch = "";
    renderModal();
    return;
  }
  state.modal = null;
  state.modalStack = [];
  prev?.onClose?.();
  $("dialog-modal")?.classList.add("hidden");
}

export function getFilteredModalItems() {
  return filterModalItems(state.modal?.items, state.modalSearch);
}

export function getCurrentSelectedModalItem() {
  const selectable = getFilteredModalItems().filter((it) => !it.isHeader);
  return selectable[state.modalSelectedIdx];
}

function createDialogSvgIcon(kind) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const addPath = (d) => {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  };
  if (kind === "sparkle") {
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("stroke-width", "1.9");
    addPath("M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z");
    addPath("M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z");
  } else if (kind === "download") {
    svg.setAttribute("width", "14");
    svg.setAttribute("height", "14");
    svg.setAttribute("stroke-width", "2");
    addPath("M12 3v12");
    addPath("m7 10 5 5 5-5");
    addPath("M5 20h14");
  }
  return svg;
}

export function renderModal() {
  const overlay = $("dialog-modal");
  const box = $("dialog-box");
  const m = state.modal;
  if (!overlay || !box || !m) {
    overlay?.classList.add("hidden");
    return;
  }
  overlay.classList.remove("hidden");
  box.className = `dialog-box size-${m.size || "medium"}`;

  const titleNode = $("dialog-title");
  titleNode.textContent = m.title || "";
  const titleWrap = titleNode.parentElement;
  if (titleWrap) {
    titleWrap.querySelectorAll(".dialog-title-icon").forEach((n) => n.remove());
    if (m.headerIcon === "sparkle") {
      const badge = el("span", "dialog-title-icon");
      badge.append(createDialogSvgIcon("sparkle"));
      titleWrap.insertBefore(badge, titleNode);
    }
  }
  const allItems = Array.isArray(m.items) ? m.items : [];
  const items = m.form ? [] : getFilteredModalItems();
  const selectableItems = items.filter((it) => !it.isHeader);
  const totalSelectable = allItems.filter((it) => !it.isHeader).length;
  const subtitleText =
    typeof m.dynamicSubtitle === "function"
      ? m.dynamicSubtitle(selectableItems.length, totalSelectable)
      : m.subtitle || "";
  const subtitleNode = $("dialog-subtitle");
  subtitleNode.textContent = subtitleText;
  subtitleNode.classList.toggle("hidden", !subtitleText);
  $("dialog-back-btn").classList.toggle("hidden", state.modalStack.length === 0);

  const searchRow = $("dialog-search-row");
  const searchInput = $("dialog-search-input");
  const showSearch = Boolean(m.searchable) && !m.inputMode && !m.form;
  searchRow.classList.toggle("hidden", !showSearch);
  if (showSearch) {
    searchInput.placeholder = m.searchPlaceholder || "输入关键字过滤…";
    if (searchInput.value !== state.modalSearch) searchInput.value = state.modalSearch;
  }

  const inputModeWrap = $("dialog-input-mode");
  const valueInput = $("dialog-value-input");
  inputModeWrap.classList.toggle("hidden", !m.inputMode);
  if (m.inputMode) {
    $("dialog-input-hint").textContent = m.inputHint || "";
    valueInput.type = m.maskInput ? "password" : "text";
    valueInput.placeholder = m.inputPlaceholder || "";
    valueInput.value = m.initialValue || "";
    setTimeout(() => valueInput.focus(), 0);
  } else if (m.searchable) {
    setTimeout(() => searchInput.focus(), 0);
  } else if (document.activeElement === $("chat-input")) {
    $("chat-input")?.blur();
  }

  const body = $("dialog-body");
  body.replaceChildren();
  if (typeof m.customRender === "function") {
    m.customRender(body);
  } else if (m.form && Array.isArray(m.form.fields)) {
    const fieldNodes = [];
    const form = el("div", "dialog-form");
    for (const field of m.form.fields) {
      const row = el("label", "dialog-form-row");
      row.append(el("span", "dialog-form-label", field.label || field.key));
      let input;
      if (field.type === "select") {
        input = document.createElement("select");
        input.className = "dialog-text-input";
        for (const opt of field.options ?? []) {
          const option = document.createElement("option");
          option.value = opt.value;
          option.textContent = opt.label;
          input.append(option);
        }
        input.value = field.value ?? field.options?.[0]?.value ?? "";
        input.addEventListener("change", () => {
          field.value = input.value;
        });
      } else if (field.type === "checkbox") {
        input = document.createElement("input");
        input.type = "checkbox";
        input.className = "dialog-checkbox";
        input.checked = field.value === "true";
        input.addEventListener("change", () => {
          field.value = input.checked ? "true" : "false";
        });
      } else {
        input = document.createElement("input");
        input.type = field.type === "password" ? "password" : "text";
        input.className = "dialog-text-input";
        input.placeholder = field.placeholder || "";
        input.value = field.value ?? "";
        input.autocomplete = "off";
        if (field.readOnly) input.readOnly = true;
        input.addEventListener("input", () => {
          field.value = input.value;
        });
      }
      fieldNodes.push([field.key, input]);
      row.append(input);
      form.append(row);
    }
    const submit = el("button", "tui-btn primary", m.form.submitLabel || "保存");
    submit.type = "button";
    submit.addEventListener("click", () => {
      const values = {};
      for (const [key, node] of fieldNodes) {
        values[key] = node.type === "checkbox" ? (node.checked ? "true" : "false") : node.value;
      }
      m.onSubmitForm?.(values);
    });
    form.append(submit);
    body.append(form);
    setTimeout(() => {
      const firstInput = body.querySelector("input:not([readonly]), select");
      if (firstInput) firstInput.focus();
    }, 0);
  } else if (m.preLines) {
    const pre = el("pre", "dialog-pre");
    renderDiffLinesInto(pre, m.preLines);
    body.append(pre);
  } else if (m.items) {
    if (selectableItems.length === 0) {
      body.append(el("div", "dialog-empty", m.emptyText || "暂无可选项"));
    } else {
      const clampedSel = Math.max(0, Math.min(selectableItems.length - 1, state.modalSelectedIdx));
      state.modalSelectedIdx = clampedSel;
      const activeItem = selectableItems[clampedSel];

      for (const item of items) {
        if (item.isHeader) {
          if (item.label) body.append(el("div", "dialog-group-header", item.label));
          continue;
        }
        const isSel = item === activeItem;
        const row = el("div", `dialog-item${isSel ? " selected" : ""}`);
        if (item.checkbox) {
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.className = "dialog-item-checkbox";
          checkbox.checked = item.checked === true;
          checkbox.addEventListener("click", (ev) => ev.stopPropagation());
          checkbox.addEventListener("change", () => {
            item.checked = checkbox.checked;
            m.onToggleItem?.(item, checkbox.checked);
          });
          row.append(checkbox);
        }
        const main = el("div", "dialog-item-main");
        main.append(el("span", "dialog-item-label", item.label));
        if (item.description) main.append(el("span", "dialog-item-desc", item.description));
        row.append(main);
        if (item.badge) {
          row.append(el("span", `dialog-item-badge${item.badgeWarn ? " warn" : ""}`, item.badge));
        }
        row.addEventListener("click", (ev) => {
          if (ev.target?.tagName === "INPUT") return;
          state.modalSelectedIdx = selectableItems.indexOf(item);
          m.onSelect?.(item);
        });
        body.append(row);
        if (isSel) {
          row.scrollIntoView({ block: "nearest" });
        }
      }
    }
  }

  const statusNode = $("dialog-status");
  statusNode.classList.toggle("hidden", !m.statusMessage);
  statusNode.textContent = m.statusMessage || "";
  const hintNode = $("dialog-hint");
  const hintText = m.footerHint || "";
  hintNode.textContent = hintText;
  hintNode.classList.toggle("hidden", !hintText);

  const actions = $("dialog-actions");
  actions.replaceChildren();
  const hasActions = Array.isArray(m.actions) && m.actions.length > 0;
  for (const act of m.actions ?? []) {
    const cls = `tui-btn small${act.primary ? " primary" : ""}${act.danger ? " danger" : ""}${act.icon ? " has-icon" : ""}`;
    const btn = el("button", cls);
    btn.type = "button";
    if (act.icon === "download") btn.append(createDialogSvgIcon("download"));
    btn.append(document.createTextNode(act.label));
    if (act.disabled) btn.disabled = true;
    btn.addEventListener("click", () => act.onClick(getCurrentSelectedModalItem()));
    actions.append(btn);
  }
  const footNode = document.querySelector(".dialog-foot");
  footNode?.classList.toggle("hidden", !hintText && !hasActions);
}
