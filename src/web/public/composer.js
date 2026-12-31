/**
 * LinCode Web UI - 输入框、附件、斜杠/@ 补全、权限与上下文浮层 (composer.js)
 */

import { PERMISSION_OPTIONS, computeContextUsagePercent, mergeSlashCommandLists, overviewTotals } from "./formatters.js";
import { $, el, makeSvgPaths, showToast } from "./markdown.js";
import {
  openAgentsModal,
  openClarifierModal,
  openCommandsModal,
  openCostModal,
  openDiffModal,
  openDoctorModal,
  openHelpModal,
  openHooksModal,
  openInitModal,
  openKeysModal,
  openMcpModal,
  openModelsModal,
  openSessionsModal,
  openTasksModal,
  openTeamModal,
  openThinkingModal,
  openToolsModal,
  openTrajectoryModal
} from "./modals.js";
import { openSettingsModal } from "./settings-panel.js";
import { formatOverviewTokens } from "./sidebar-review.js";
import { api, post, state } from "./state.js";
import {
  renderTranscript,
  scrollTimelineToBottom,
  toggleAllToolGroups,
  toggleAllToolOutputs
} from "./transcript.js";
import { openUpdateModal } from "./updater-client.js";

const hooks = {
  onRefreshSessions: async () => {},
  onRefreshState: async () => {},
  onReloadCurrentMessages: async () => {},
  onRenderHeaderAndMeta: () => {},
  onRenderSidebar: () => {},
  onSetPermissionMode: async () => {},
  onSetRunning: () => {},
  onSetRuntimeMode: async () => {},
  onSetWelcomeNotice: () => {},
  onCloseModelPopup: () => {},
  onCloseContextMenu: () => {},
  onOpenPluginsPage: async () => {},
  onCreateNewTaskSession: async () => {},
  onConnectSse: async () => {}
};

export function configureComposer(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

export function isContextPopupOpen() {
  return contextPopupOpen;
}

let contextPopupOpen = false;

export function closeContextPopup() {
  contextPopupOpen = false;
  const popup = $("context-popup");
  if (!popup) return;
  popup.classList.add("hidden");
  popup.replaceChildren();
}

export function renderContextPopup() {
  const popup = $("context-popup");
  if (!popup) return;
  const info = computeContextUsagePercent(state);
  const { mainTokens, mainTools, agentTokens, agentTools } = overviewTotals(state);
  popup.replaceChildren();

  popup.append(el("div", "ctx-pop-title", "上下文窗口"));

  const headRow = el("div", "ctx-pop-head-row");
  headRow.append(
    el("span", "ctx-pop-pct", `已用 ${info.percent}%`),
    el("span", "ctx-pop-tokens", `${formatOverviewTokens(info.usedTokens)} / ${formatOverviewTokens(info.maxTokens)} 个 token`)
  );
  popup.append(headRow);

  const track = el("div", "ctx-pop-bar-track");
  const fill = el("div", `ctx-pop-bar-fill ${info.level}`);
  fill.style.width = `${info.usedTokens > 0 ? Math.max(2, info.percent) : 0}%`;
  track.append(fill);
  popup.append(track);

  const list = el("div", "ctx-pop-list");
  const addRow = (dotCls, label, valueText) => {
    const row = el("div", "ctx-pop-row");
    const left = el("span", "ctx-pop-left");
    left.append(el("span", `ctx-pop-dot ${dotCls}`), el("span", "ctx-pop-label", label));
    row.append(left, el("span", "ctx-pop-val", valueText));
    list.append(row);
  };
  addRow("used", "当前对话", formatOverviewTokens(info.usedTokens));
  addRow("free", "可用空间", formatOverviewTokens(info.remainingTokens));
  popup.append(list);

  popup.append(el("div", "ctx-pop-divider"));
  popup.append(el("div", "ctx-pop-subtitle", "本会话消耗"));

  const usageList = el("div", "ctx-pop-list");
  const addPlainRow = (label, valueText) => {
    const row = el("div", "ctx-pop-row");
    row.append(el("span", "ctx-pop-label", label), el("span", "ctx-pop-val", valueText));
    usageList.append(row);
  };
  addPlainRow("主模型", `${formatOverviewTokens(mainTokens)} tokens`);
  if (agentTokens > 0 || agentTools > 0) {
    addPlainRow("子代理", `${formatOverviewTokens(agentTokens)} tokens`);
  }
  addPlainRow("工具调用", `${mainTools + agentTools} 次`);
  popup.append(usageList);

  if (info.usedTokens > 0 && !state.isRunning) {
    const compactBtn = el("button", "ctx-pop-action-btn", "压缩上下文");
    compactBtn.type = "button";
    compactBtn.addEventListener("click", () => {
      closeContextPopup();
      void runSlashCommand("/compact");
    });
    popup.append(compactBtn);
  }
}

export function toggleContextPopup(force) {
  const next = force !== undefined ? Boolean(force) : !contextPopupOpen;
  if (!next) {
    closeContextPopup();
    return;
  }
  hooks.onCloseModelPopup();
  togglePermPopup(false);
  closeSlashPopup();
  hooks.onCloseContextMenu();
  contextPopupOpen = true;
  const popup = $("context-popup");
  if (popup) popup.classList.remove("hidden");
  renderContextPopup();
  void hooks.onRefreshState().then(() => {
    if (contextPopupOpen) renderContextPopup();
  }).catch(() => {});
}

export function renderContextRing() {
  const btn = $("meta-context-btn");
  const ring = $("ctx-ring-progress");
  if (!btn || !ring) return;
  const info = computeContextUsagePercent(state);
  const circumference = 50.27;
  const offset = circumference - (circumference * info.percent) / 100;
  ring.setAttribute("stroke-dashoffset", offset.toFixed(2));
  ring.classList.remove("normal", "warn", "danger");
  ring.classList.add(info.level);
  btn.title = `上下文窗口 (${info.percent}%)`;
  if (contextPopupOpen) renderContextPopup();
}

function getMergedSlashCommands(query = "") {
  return mergeSlashCommandLists(state.serverCommands, query);
}

function getAtMentionMatch(text, cursorPos) {
  const before = text.slice(0, cursorPos);
  const m = /(?:^|[\s(\[{"'`:,，；：])@([^\s"'`<>()[\]{}，。；：、,!?;]*)$/.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  const atIdx = before.length - query.length - 1;
  return { query, start: atIdx, end: cursorPos };
}

const SLASH_ARG_DESC = {
  on: "开启",
  off: "关闭",
  status: "查看当前状态",
  detect: "自动探测路径",
  set: "设置自定义路径",
  clear: "清除已保存配置",
  md: "导出为 Markdown",
  json: "导出为 JSON",
  initial: "恢复默认设置",
  rely: "更新 LinCode 框架依赖"
};

export function parseSlashUsageArgs(cmd) {
  const usage = String(cmd?.usage || "").trim();
  const cmdName = String(cmd?.name || "").trim();
  if (!usage || !cmdName) {
    return { hasArgs: false, enumOptions: [], usageText: cmdName };
  }
  const rest = usage.startsWith(cmdName) ? usage.slice(cmdName.length).trim() : "";
  if (!rest) {
    return { hasArgs: false, enumOptions: [], usageText: usage };
  }
  const bracketMatch = rest.match(/^\[([^\]]+)\]/);
  const enumOptions = [];
  if (bracketMatch && bracketMatch[1].includes("|")) {
    for (const rawPart of bracketMatch[1].split("|")) {
      const display = rawPart.trim();
      if (!display) continue;
      const spaceIdx = display.indexOf(" ");
      const value = spaceIdx === -1 ? display : display.slice(0, spaceIdx);
      const needsMore = spaceIdx !== -1 || display.includes("<");
      enumOptions.push({
        value,
        display,
        needsMore,
        description: SLASH_ARG_DESC[value.toLowerCase()] || (needsMore ? `带参数：${display}` : `选项：${display}`)
      });
    }
  }
  return { hasArgs: true, enumOptions, usageText: usage };
}

export function applyAutocompleteSelection(chosen, submitIfSlash = false) {
  const input = $("chat-input");
  if (!chosen || !input) return;
  if (state.popupKind === "mention" && state.mentionRange) {
    const val = input.value;
    const before = val.slice(0, state.mentionRange.start);
    const after = val.slice(state.mentionRange.end);
    const inserted = `${chosen.name} `;
    input.value = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    input.setSelectionRange(nextPos, nextPos);
    autoResizeInput();
    closeSlashPopup();
    input.focus();
    return;
  }
  if (state.popupKind === "slash_arg") {
    input.value = `${chosen.cmdName} ${chosen.name}${chosen.needsMore ? " " : ""}`;
    autoResizeInput();
    closeSlashPopup();
    input.focus();
    return;
  }
  const argInfo = parseSlashUsageArgs(chosen);
  if (submitIfSlash && !argInfo.hasArgs) {
    closeSlashPopup();
    input.value = "";
    autoResizeInput();
    void runSlashCommand(chosen.name);
    return;
  }
  input.value = argInfo.hasArgs ? `${chosen.name} ` : chosen.name;
  autoResizeInput();
  if (argInfo.hasArgs) {
    updateSlashPopupFromInput();
  } else {
    closeSlashPopup();
  }
  input.focus();
}

export function updateSlashPopupFromInput() {
  const input = $("chat-input");
  const val = input.value;
  clearTimeout(state.mentionFetchTimer);

  if (val.startsWith("/") && !val.includes("\n")) {
    const firstSpace = val.indexOf(" ");
    if (firstSpace === -1) {
      state.popupKind = "slash";
      state.slashArgMeta = null;
      state.mentionRange = null;
      state.slashItems = getMergedSlashCommands(val);
      state.slashOpen = state.slashItems.length > 0;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
      return;
    }
    const cmdName = val.slice(0, firstSpace).toLowerCase();
    const argRest = val.slice(firstSpace + 1);
    const matchedCmd = getMergedSlashCommands("/").find((c) => c.name.toLowerCase() === cmdName);
    if (!matchedCmd) {
      closeSlashPopup();
      return;
    }
    const argInfo = parseSlashUsageArgs(matchedCmd);
    if (!argInfo.hasArgs) {
      closeSlashPopup();
      return;
    }
    state.mentionRange = null;
    if (argInfo.enumOptions.length > 0 && !argRest.includes(" ")) {
      const needle = argRest.trim().toLowerCase();
      const filtered = argInfo.enumOptions.filter((o) => !needle || o.value.toLowerCase().startsWith(needle));
      state.popupKind = "slash_arg";
      state.slashArgMeta = {
        cmd: matchedCmd,
        usageText: argInfo.usageText,
        unmatched: filtered.length === 0 && needle !== ""
      };
      state.slashItems = filtered.map((opt) => ({
        name: opt.value,
        display: opt.display,
        needsMore: opt.needsMore,
        description: opt.description,
        cmdName: matchedCmd.name
      }));
      state.slashOpen = true;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
      return;
    }
    state.popupKind = "slash_hint";
    state.slashArgMeta = {
      cmd: matchedCmd,
      usageText: argInfo.usageText,
      unmatched: false
    };
    state.slashItems = [];
    state.slashOpen = true;
    state.slashSelectedIdx = 0;
    renderSlashPopup();
    return;
  }

  const cursorPos = typeof input.selectionStart === "number" ? input.selectionStart : val.length;
  const mention = getAtMentionMatch(val, cursorPos);
  if (!mention) {
    closeSlashPopup();
    return;
  }

  state.popupKind = "mention";
  state.mentionRange = { start: mention.start, end: mention.end };
  state.mentionFetchTimer = setTimeout(async () => {
    try {
      const data = await api(`/api/files?q=${encodeURIComponent(mention.query)}&limit=16`);
      if (state.popupKind !== "mention") return;
      state.slashItems = (data.files ?? []).map((relPath) => ({
        name: `@${relPath}`,
        description: "引用工作区文件上下文"
      }));
      state.slashOpen = state.slashItems.length > 0;
      state.slashSelectedIdx = 0;
      renderSlashPopup();
    } catch {
      closeSlashPopup();
    }
  }, 60);
}

export function closeSlashPopup() {
  clearTimeout(state.mentionFetchTimer);
  state.slashOpen = false;
  state.mentionRange = null;
  state.popupKind = "slash";
  $("slash-popup")?.classList.add("hidden");
}

const SLASH_CMD_META = {
  "/plan": { group: "模式", label: "计划", icon: ["M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2", "M9 5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v0a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2Z", "M9 12h6", "M9 16h4"] },
  "/build": { group: "模式", label: "构建", icon: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"] },
  "/new": { group: "指令", label: "新会话", icon: ["M12 5v14", "M5 12h14"] },
  "/fork": { group: "指令", label: "分叉", icon: ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M18 9a9 9 0 0 1-9 9"] },
  "/compact": { group: "指令", label: "压缩", icon: ["M4 14h6v6", "M20 10h-6V4", "m14 10 7-7", "m3 21 7-7"] },
  "/perm": { group: "指令", label: "权限", icon: ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"] },
  "/models": { group: "指令", label: "模型", icon: ["M12 2 14.6 9.4 22 12l-7.4 2.6L12 22l-2.6-7.4L2 12l7.4-2.6Z"] },
  "/thinking": { group: "指令", label: "思考强度", icon: ["M12 3a6 6 0 0 0-3 11.2V17a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1v-2.8A6 6 0 0 0 12 3Z", "M9 21h6"] },
  "/sessions": { group: "指令", label: "会话管理", icon: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"] },
  "/tasks": { group: "工具", label: "任务进度", icon: ["m9 11 3 3L22 4", "M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"] },
  "/diff": { group: "工具", label: "文件变更", icon: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M12 18v-6", "M9 15h6"] },
  "/plugins": { group: "工具", label: "插件中心", icon: ["M12 2v4", "M12 18v4", "m4.93 4.93 2.83 2.83", "m16.24 16.24 2.83 2.83", "M2 12h4", "M18 12h4"] },
  "/tools": { group: "工具", label: "工具列表", icon: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"] },
  "/doctor": { group: "工具", label: "环境自检", icon: ["M22 12h-4l-3 9L9 3l-3 9H2"] },
  "/help": { group: "工具", label: "帮助", icon: ["M12 17h.01", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z"] },
  "/clear": { group: "指令", label: "清屏", icon: ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"] }
};

export function renderSlashPopup() {
  const popup = $("slash-popup");
  if (!popup) return;
  if (!state.slashOpen || state.slashItems.length === 0) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren();

  if (state.popupKind === "mention") {
    popup.append(el("div", "slash-group-title", "工作区文件"));
    state.slashItems.forEach((item, idx) => {
      const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
      row.type = "button";
      const left = el("div", "slash-item-left");
      left.append(
        makeSvgPaths(["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"], 14),
        el("span", "slash-label", item.name)
      );
      row.append(left, el("span", "slash-desc", item.description));
      row.addEventListener("click", () => applyAutocompleteSelection(item, false));
      popup.append(row);
    });
    return;
  }

  if (state.popupKind === "slash_arg" || state.popupKind === "slash_hint") {
    const meta = state.slashArgMeta;
    const headerText = meta?.unmatched
      ? `未匹配可选参数 · 用法：${meta.usageText}`
      : `参数提示 · ${meta?.usageText || ""}`;
    popup.append(el("div", `slash-group-title${meta?.unmatched ? " slash-arg-warn" : ""}`, headerText));
    if (state.popupKind === "slash_hint") {
      popup.append(el("div", "slash-hint-row", meta?.cmd?.description || "输入参数后按回车执行"));
      return;
    }
    state.slashItems.forEach((item, idx) => {
      const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
      row.type = "button";
      const left = el("div", "slash-item-left");
      left.append(
        el("span", "slash-label", item.display || item.name),
        el("span", "slash-slug", item.cmdName)
      );
      row.append(left, el("span", "slash-desc", item.description || ""));
      row.addEventListener("click", () => applyAutocompleteSelection(item, false));
      popup.append(row);
    });
    return;
  }

  // 分组命令候选（图标 + 中文名 + 弱化英文命令 + 右侧说明）
  let lastGroup = "";
  state.slashItems.forEach((item, idx) => {
    const meta = SLASH_CMD_META[item.name] || { group: "其他", label: item.name.replace(/^\//, ""), icon: ["M4 17 10 11 4 5", "M12 19h8"] };
    if (meta.group !== lastGroup) {
      lastGroup = meta.group;
      popup.append(el("div", "slash-group-title", meta.group));
    }
    const row = el("button", `slash-item${idx === state.slashSelectedIdx ? " selected" : ""}`);
    row.type = "button";
    const left = el("div", "slash-item-left");
    left.append(
      makeSvgPaths(meta.icon, 15),
      el("span", "slash-label", meta.label),
      el("span", "slash-slug", item.name.replace(/^\//, ""))
    );
    row.append(left, el("span", "slash-desc", item.description || ""));
    row.addEventListener("click", () => applyAutocompleteSelection(item, false));
    popup.append(row);
  });
}

export function togglePermPopup(force) {
  state.permOpen = force !== undefined ? force : !state.permOpen;
  if (state.permOpen) {
    hooks.onCloseModelPopup();
    closeSlashPopup();
    closeContextPopup();
    const curIdx = PERMISSION_OPTIONS.findIndex((o) => o.mode === state.permissionMode);
    state.permSelectedIdx = curIdx >= 0 ? curIdx : 0;
  }
  renderPermPopup();
  hooks.onRenderHeaderAndMeta();
}

export function renderPermPopup() {
  const popup = $("perm-popup");
  if (!popup) return;
  if (!state.permOpen) {
    popup.classList.add("hidden");
    return;
  }
  popup.classList.remove("hidden");
  popup.replaceChildren(el("div", "perm-popup-title", "应如何批准操作？"));
  PERMISSION_OPTIONS.forEach((opt, idx) => {
    const active = opt.mode === state.permissionMode;
    const dangerCls = opt.danger ? " is-danger" : "";
    const row = el("button", `perm-option${active ? " active" : ""}${dangerCls}${idx === state.permSelectedIdx ? " selected" : ""}`);
    row.type = "button";
    const left = el("div", "perm-opt-body");
    const top = el("div", "perm-opt-top");
    top.append(el("span", "perm-opt-label", opt.label));
    if (opt.badge) top.append(el("span", "perm-opt-badge", opt.badge));
    left.append(top, el("div", "perm-opt-desc", opt.description));
    row.append(left);
    if (active) {
      const check = el("span", "perm-opt-check", "✓");
      row.append(check);
    }
    row.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      togglePermPopup(false);
      await hooks.onSetPermissionMode(opt.mode);
    });
    popup.append(row);
  });
}

async function runSlashCommand(rawLine) {
  const trimmed = rawLine.trim();
  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

  if (cmd === "/plan") {
    await hooks.onSetRuntimeMode("plan");
    showToast("已切换至 Plan 只读规划模式");
    return;
  }
  if (cmd === "/build") {
    await hooks.onSetRuntimeMode("build");
    showToast("已切换至 Build 读写构建模式");
    return;
  }
  if (cmd === "/models" || cmd === "/model") {
    await openSettingsModal("models");
    return;
  }
  if (cmd === "/thinking" || cmd === "/think") {
    await openThinkingModal();
    return;
  }
  if (cmd === "/sessions" && !arg) {
    await openSessionsModal();
    return;
  }
  if (cmd === "/new") {
    await hooks.onCreateNewTaskSession();
    return;
  }
  if (cmd === "/fork") {
    const res = await post(`/api/sessions/${encodeURIComponent(state.sessionId)}/fork`, {});
    showToast(`已分叉新会话 ${res.sessionId}`);
    await hooks.onRefreshSessions();
    await hooks.onReloadCurrentMessages();
    return;
  }
  if (cmd === "/compact") {
    try {
      const res = await post("/api/compact", { instructions: arg || undefined, force: true });
      showToast(res.compacted ? `已压缩 ${res.compactedMessages} 条消息 (${res.beforeTokens}→${res.afterTokens})` : "无需压缩");
      await hooks.onRefreshState();
    } catch (err) {
      showToast(`压缩失败: ${err.message}`, "error");
    }
    return;
  }
  if (cmd === "/tasks") { openTasksModal(); return; }
  if (cmd === "/diff") { openDiffModal(0); return; }
  if (cmd === "/keys" || cmd === "/shortcuts") { openKeysModal(); return; }
  if (cmd === "/help") { openHelpModal(); return; }
  if (cmd === "/trajectory" || cmd === "/trace") { await openTrajectoryModal(); return; }
  if (cmd === "/cost") { await openCostModal(); return; }
  if (cmd === "/doctor") { await openDoctorModal(); return; }
  if (cmd === "/update" || cmd === "/updata") {
    const sub = arg.toLowerCase();
    if (!sub || sub === "check" || sub === "status" || sub === "rely" || sub === "apply") {
      await openUpdateModal(sub || "check");
      return;
    }
  }
  if (cmd === "/init" && !arg) { await openInitModal(); return; }
  if (cmd === "/tools") { await hooks.onOpenPluginsPage("tools"); return; }
  if (cmd === "/plugins") { await hooks.onOpenPluginsPage("all"); return; }
  if (cmd === "/mcp" && !arg) { await openMcpModal(); return; }
  if (cmd === "/hooks") { await openHooksModal(); return; }
  if (cmd === "/commands" && !arg) { await openCommandsModal(); return; }
  if (cmd === "/agents") { await openAgentsModal(); return; }
  if (cmd === "/clarify" && !arg) { await openClarifierModal(); return; }
  if ((cmd === "/team" || cmd === "/teams") && !arg) { await openTeamModal(); return; }
  if (cmd === "/perm") { togglePermPopup(true); return; }
  if (cmd === "/clear") {
    state.entries = [];
    renderTranscript();
    return;
  }

  // 兜底转发给 CommandRegistry（如自定义插件注册的斜杠命令或带参 /mcp）
  try {
    const res = await post("/api/commands/execute", { line: trimmed });
    if (!res.handled) {
      showToast(`未知命令: ${cmd}`, "error");
      return;
    }
    if (res.action === "prompt" && typeof res.prompt === "string" && res.prompt.trim() !== "") {
      await post("/api/chat/turn", { input: res.prompt });
      hooks.onSetRunning(true);
      return;
    }
    const outputLines = res.lines ?? [];
    if (state.entries.length === 0) {
      if (outputLines.length > 0) {
        const hasError = outputLines.some((l) => l.kind === "error");
        const hasWarn = outputLines.some((l) => l.kind === "warn");
        const joined = outputLines.map((l) => l.text).join("\n");
        hooks.onSetWelcomeNotice(joined, hasError ? "error" : hasWarn ? "warn" : "info");
      }
    } else {
      for (const l of outputLines) {
        state.entries.push({ kind: "note", level: l.kind === "error" ? "error" : l.kind === "warn" ? "warn" : "", text: l.text });
      }
    }
    if (res.action === "clear") state.entries = [];
    renderTranscript();
  } catch (err) {
    showToast(`命令执行失败: ${err.message}`, "error");
  }
}

export function autoResizeInput() {
  const input = $("chat-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(160, Math.max(24, input.scrollHeight))}px`;
}

const pendingAttachments = [];

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function renderAttachmentBar() {
  const bar = $("attachment-bar");
  if (!bar) return;
  bar.textContent = "";
  if (pendingAttachments.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  pendingAttachments.forEach((att, idx) => {
    const chip = document.createElement("span");
    chip.className = "attachment-chip";
    const label = att.type === "image" ? `🖼 ${att.alt || att.source.mediaType}` : `📄 ${att.filename}`;
    chip.append(document.createTextNode(label));
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "attachment-rm";
    rm.textContent = "×";
    rm.addEventListener("click", () => {
      pendingAttachments.splice(idx, 1);
      renderAttachmentBar();
    });
    chip.append(rm);
    bar.append(chip);
  });
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf(",");
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

export async function handleSelectedFiles(fileList) {
  for (const file of Array.from(fileList || [])) {
    if (pendingAttachments.length >= 8) {
      showToast("单条消息最多附加 8 个文件", "error");
      break;
    }
    if (file.size > 5 * 1024 * 1024) {
      showToast(`文件 '${file.name}' 超过 5MB 上限`, "error");
      continue;
    }
    const mime = file.type || "application/octet-stream";
    if (IMAGE_MIMES.has(mime)) {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "image",
        source: { type: "base64", mediaType: mime, data },
        alt: file.name
      });
    } else if (
      mime.startsWith("text/") ||
      mime === "application/json" ||
      mime === "image/svg+xml" ||
      /\.(md|txt|json|yaml|yml|ts|js|mjs|py|c|h|cpp|eprj3|kicad_sch|kicad_pcb|csv|xml|svg)$/i.test(file.name)
    ) {
      const text = await file.text();
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "text", text },
        sizeBytes: file.size
      });
    } else {
      const data = await readFileAsBase64(file);
      pendingAttachments.push({
        type: "file",
        filename: file.name,
        mimeType: mime,
        source: { type: "base64", data },
        sizeBytes: file.size
      });
    }
  }
  renderAttachmentBar();
}

export async function sendCurrentInput() {
  if (state.isRunning) {
    try {
      const res = await post("/api/chat/cancel", {
        ...(state.sessionId ? { sessionId: state.sessionId } : {})
      });
      if (!res || res.cancelled === false) {
        state.optimisticTurnPending = false;
        state.entries = state.entries.filter((e) => e.kind !== "thinking");
        hooks.onSetRunning(false);
        renderTranscript();
        await hooks.onRefreshState();
        await hooks.onReloadCurrentMessages();
      } else {
        // 若 SSE 意外断连导致未收到 turn:end，兜底同步运行态
        setTimeout(() => {
          if (state.isRunning) {
            void hooks.onRefreshState().then(() => {
              if (!state.isRunning) {
                state.entries = state.entries.filter((e) => e.kind !== "thinking");
                renderTranscript();
                void hooks.onReloadCurrentMessages();
              }
            }).catch(() => {});
          }
        }, 2500);
      }
    } catch (err) {
      showToast(`取消失败: ${err.message}`, "error");
    }
    return;
  }
  const chatInputEl = $("chat-input");
  const input = chatInputEl.value.trim();
  const attachments = pendingAttachments.splice(0, pendingAttachments.length);
  renderAttachmentBar();
  if (!input && attachments.length === 0) {
    if (chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
    return;
  }

  if (input) {
    state.inputHistory.push(input);
    state.inputHistoryIdx = -1;
  }
  chatInputEl.value = "";
  autoResizeInput();
  closeSlashPopup();
  queueMicrotask(() => {
    if (chatInputEl.value.trim() === "" && chatInputEl.value !== "") {
      chatInputEl.value = "";
      autoResizeInput();
    }
  });

  if (input.startsWith("/") && attachments.length === 0) {
    await runSlashCommand(input);
    return;
  }

  const displayText =
    input ||
    `[附件: ${attachments.map((a) => (a.type === "image" ? a.alt || "image" : a.filename)).join(", ")}]`;

  try {
    // 立即切入对话视图并展示用户消息，避免等待 SSE 首帧或短时断连造成页面停留在欢迎页
    state.optimisticTurnPending = true;
    state.turnStartMs = Date.now();
    if (!state.sessionTitle && displayText) {
      const line = displayText.replace(/\s+/g, " ").trim();
      state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
    }
    state.entries.push({ kind: "user", text: displayText, optimistic: true, turnStartMs: state.turnStartMs });
    state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
    state.userScrolledUp = false;
    hooks.onSetRunning(true);
    hooks.onSetWelcomeNotice("");
    renderTranscript();
    hooks.onRenderSidebar();

    if (!state.sseConnected) {
      void hooks.onConnectSse();
    }

    await post("/api/chat/turn", {
      input,
      ...(state.sessionId ? { sessionId: state.sessionId } : {}),
      ...(attachments.length > 0 ? { attachments } : {})
    });
  } catch (err) {
    state.optimisticTurnPending = false;
    state.entries = state.entries.filter((e) => !(e.kind === "user" && e.optimistic) && e.kind !== "thinking");
    hooks.onSetRunning(false);
    renderTranscript();
    showToast(`发送失败: ${err.message}`, "error");
    $("chat-input").value = input;
    pendingAttachments.push(...attachments);
    renderAttachmentBar();
    autoResizeInput();
  }
}
