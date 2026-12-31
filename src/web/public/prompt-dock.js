/**
 * LinCode Web UI 原地交互面板 (PromptDock：审批与 tool-question 提问交互)
 */

import { $, el, renderDiffLinesInto, showToast } from "./markdown.js";
import { hasActiveDock, post, state } from "./state.js";

let syncViewCallback = () => {};

export function configurePromptDock(options = {}) {
  if (typeof options.onSyncViewMode === "function") {
    syncViewCallback = options.onSyncViewMode;
  }
}

export function initQuestionDraft(qItem) {
  state.questionDraft = {
    questionId: qItem.questionId,
    questions: qItem.questions,
    qIdx: 0,
    answers: qItem.questions.map(() => new Set()),
    customInputs: qItem.questions.map(() => ""),
    editingCustom: false,
    validationMessage: "",
    missingHighlight: new Set()
  };
  state.dockSelectedIdx = 0;
}

export function isQuestionAnswered(draft, idx) {
  if (!draft || idx < 0 || idx >= draft.questions.length) return false;
  const selected = draft.answers[idx];
  const custom = typeof draft.customInputs[idx] === "string" ? draft.customInputs[idx].trim() : "";
  return Boolean((selected && selected.size > 0) || custom !== "");
}

export function getUnansweredQuestionIndices(draft) {
  if (!draft) return [];
  const missing = [];
  for (let i = 0; i < draft.questions.length; i += 1) {
    if (!isQuestionAnswered(draft, i)) missing.push(i);
  }
  return missing;
}

export function buildQuestionSubmissionPayload(draft) {
  return draft.questions.map((q, i) => {
    const selected = [...draft.answers[i]];
    const custom = typeof draft.customInputs[i] === "string" ? draft.customInputs[i].trim() : "";
    if (custom) {
      if (q.multiple) {
        if (!selected.includes(custom)) selected.push(custom);
      } else {
        return [custom];
      }
    }
    return selected;
  });
}

function getCurrentDockOptions() {
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    const opts = [{ id: "allow", label: "允许执行" }];
    if (!item.requireExplicitConfirm && item.suggestedRule) {
      opts.push({ id: "allow_session", label: "本会话记住", description: item.suggestedRule.label });
      opts.push({ id: "allow_project", label: "项目永久记住", description: item.suggestedRule.label });
    } else if (!item.requireExplicitConfirm) {
      opts.push({ id: "allow_session", label: "本会话始终允许" });
    }
    opts.push({ id: "deny", label: "拒绝执行" });
    return opts;
  }
  if (state.questionDraft) {
    const q = state.questionDraft.questions[state.questionDraft.qIdx];
    const opts = q.options.map((o, idx) => ({
      id: `opt_${idx}`,
      label: o.label,
      description: o.description,
      skipValidation: o.skipValidation === true
    }));
    if (q.allowCustom !== false) {
      opts.push({ id: "__custom__", label: "自定义输入", description: "输入自己的回答", isCustom: true, skipValidation: false });
    }
    return opts;
  }
  return [];
}

async function submitApprovalDecision(optId) {
  const item = state.pendingApprovals[0];
  if (!item) return;
  const approved = optId === "allow" || optId === "allow_session" || optId === "allow_project";
  const scope = optId === "allow_project" ? "project" : optId === "allow_session" ? "session" : "once";
  try {
    await post(`/api/approvals/${encodeURIComponent(item.approvalId)}/decision`, { approved, scope });
  } catch (err) {
    showToast(`审批提交失败: ${err.message}`, "error");
    state.pendingApprovals.shift();
    syncViewCallback();
  }
}

async function submitQuestionAnswers(cancelled) {
  const draft = state.questionDraft;
  if (!draft) return;
  const payload = cancelled ? null : buildQuestionSubmissionPayload(draft);
  try {
    await post(`/api/questions/${encodeURIComponent(draft.questionId)}/answer`, { answers: payload });
  } catch (err) {
    showToast(`提交回答失败: ${err.message}`, "error");
    state.pendingQuestions.shift();
    state.questionDraft = null;
    syncViewCallback();
  }
}

function moveToQuestion(nextIdx) {
  const draft = state.questionDraft;
  if (!draft) return;
  const clamped = Math.max(0, Math.min(draft.questions.length - 1, nextIdx));
  draft.qIdx = clamped;
  draft.editingCustom = false;
  state.dockSelectedIdx = 0;
  renderPromptDock();
}

function trySubmitQuestionAnswers(options = {}) {
  const draft = state.questionDraft;
  if (!draft) return;
  const bypassValidation = options.bypassValidation === true;
  if (!bypassValidation) {
    const missing = getUnansweredQuestionIndices(draft);
    if (missing.length > 0) {
      draft.missingHighlight = new Set(missing);
      const labels = missing.map((i) => `第 ${i + 1} 题`).join("、");
      draft.validationMessage = `还有 ${missing.length} 道问题未作答（${labels}），请补齐后再提交，或点击「取消」跳过。`;
      draft.qIdx = missing[0];
      draft.editingCustom = false;
      state.dockSelectedIdx = 0;
      renderPromptDock();
      return;
    }
  }
  draft.validationMessage = "";
  draft.missingHighlight = new Set();
  void submitQuestionAnswers(false);
}

function confirmQuestionOption(idx) {
  const draft = state.questionDraft;
  if (!draft) return;
  const q = draft.questions[draft.qIdx];
  const opts = getCurrentDockOptions();
  const opt = opts[idx];
  if (!opt) return;

  if (opt.isCustom) {
    draft.editingCustom = true;
    draft.validationMessage = "";
    renderPromptDock();
    return;
  }

  if (q.multiple) {
    if (draft.answers[draft.qIdx].has(opt.label)) draft.answers[draft.qIdx].delete(opt.label);
    else draft.answers[draft.qIdx].add(opt.label);
    if (isQuestionAnswered(draft, draft.qIdx)) {
      draft.missingHighlight.delete(draft.qIdx);
      draft.validationMessage = "";
    }
    renderPromptDock();
    return;
  }

  draft.answers[draft.qIdx] = new Set([opt.label]);
  draft.customInputs[draft.qIdx] = "";
  draft.missingHighlight.delete(draft.qIdx);
  draft.validationMessage = "";

  if (opt.skipValidation) {
    trySubmitQuestionAnswers({ bypassValidation: true });
    return;
  }
  if (draft.qIdx + 1 < draft.questions.length) {
    moveToQuestion(draft.qIdx + 1);
  } else {
    trySubmitQuestionAnswers();
  }
}

export function renderPromptDock() {
  const dock = $("prompt-dock");
  if (!dock) return;
  dock.replaceChildren();
  clearInterval(state.approvalTicker);

  // 1. 优先渲染挂起审批
  if (state.pendingApprovals.length > 0) {
    const item = state.pendingApprovals[0];
    dock.className = "prompt-dock kind-approval";
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    const headerTitle = item.kind === "escalation"
      ? "提权高危操作确认"
      : item.kind === "delete"
        ? "删除操作确认"
        : `LinCode 希望执行 ${item.toolName}`;
    const promptText = item.kind === "escalation"
      ? "检测到提权请求，是否授权继续？"
      : item.kind === "delete"
        ? `确认删除 ${item.targetScope}？`
        : `目标范围：${item.targetScope}`;

    const headRow = el("div", "dock-header-row");
    headRow.append(el("span", "dock-header-title", headerTitle));
    const countdownNode = el("span", "dim-text", "");
    headRow.append(countdownNode);
    dock.append(headRow);

    state.approvalDeadline = Date.now() + (item.timeoutMs ?? 120000);
    const updateTick = () => {
      const remain = Math.max(0, Math.round((state.approvalDeadline - Date.now()) / 1000));
      countdownNode.textContent = `自动拒绝倒计时 ${remain}s`;
    };
    updateTick();
    state.approvalTicker = setInterval(updateTick, 500);

    dock.append(el("div", "dock-prompt", promptText));

    const detailLines = [
      `目标: ${item.targetScope}`,
      `说明: ${item.summary}`,
      ...(item.diffLines ?? []).slice(0, 18)
    ];
    const detailsPre = el("pre", "dock-details");
    renderDiffLinesInto(detailsPre, detailLines);
    dock.append(detailsPre);

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const row = el("div", `dock-opt${i === state.dockSelectedIdx ? " selected" : ""}`);
      row.append(el("div", "dock-opt-main", `${i + 1}. ${opt.label}`));
      if (opt.description) row.append(el("div", "dock-opt-desc", opt.description));
      row.addEventListener("click", () => {
        state.dockSelectedIdx = i;
        void submitApprovalDecision(opt.id);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    const btns = el("div", "dock-footer-actions");
    const denyBtn = el("button", "tui-btn danger small", "拒绝");
    denyBtn.addEventListener("click", () => void submitApprovalDecision("deny"));
    btns.append(denyBtn);
    if (!item.requireExplicitConfirm) {
      const sessionBtn = el("button", "tui-btn small", "本次会话允许");
      sessionBtn.addEventListener("click", () => void submitApprovalDecision("allow_session"));
      btns.append(sessionBtn);
    }
    const allowBtn = el("button", "tui-btn primary small", "允许一次");
    allowBtn.addEventListener("click", () => void submitApprovalDecision("allow"));
    btns.append(allowBtn);
    foot.append(btns);
    dock.append(foot);
    return;
  }

  // 2. 渲染 tool-question 提问面板
  if (state.pendingQuestions.length > 0) {
    const qItem = state.pendingQuestions[0];
    if (!state.questionDraft || state.questionDraft.questionId !== qItem.questionId) {
      initQuestionDraft(qItem);
    }
    const draft = state.questionDraft;
    if (!(draft.missingHighlight instanceof Set)) {
      draft.missingHighlight = new Set();
    }
    const q = draft.questions[draft.qIdx];
    const opts = getCurrentDockOptions();
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    dock.className = "prompt-dock kind-question";
    const headRow = el("div", "dock-header-row");
    const headerTitle = draft.questions.length > 1
      ? `${q.header || "问题确认"} (${draft.qIdx + 1}/${draft.questions.length})`
      : `${q.header || "问题确认"}`;
    headRow.append(el("span", "dock-header-title", headerTitle));

    if (draft.questions.length > 1) {
      const tabs = el("div", "dock-tabs");
      draft.questions.forEach((item, idx) => {
        const answered = isQuestionAnswered(draft, idx);
        const missingAlert = draft.missingHighlight.has(idx) && !answered;
        const tabClass = [
          "dock-tab",
          idx === draft.qIdx ? "active" : "",
          answered ? "answered" : "unanswered",
          missingAlert ? "missing-alert" : ""
        ].filter(Boolean).join(" ");
        const tabLabel = `${item.header || `Q${idx + 1}`}${answered ? " ✓" : ""}`;
        const tab = el("button", tabClass, tabLabel);
        tab.type = "button";
        tab.addEventListener("click", () => moveToQuestion(idx));
        tabs.append(tab);
      });
      headRow.append(tabs);
    }
    dock.append(headRow);
    dock.append(el("div", "dock-prompt", q.question));

    const optList = el("div", "dock-options");
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const selected = i === state.dockSelectedIdx;
      const checked = opt.isCustom
        ? draft.customInputs[draft.qIdx].trim() !== ""
        : draft.answers[draft.qIdx].has(opt.label);
      const row = el("div", `dock-opt${checked ? " active" : ""}${selected ? " selected" : ""}`);
      const indicator = el("span", `dock-opt-indicator${q.multiple ? " multi" : ""}`, checked ? "✓" : "");
      const content = el("div", "dock-opt-content");
      content.append(el("div", "dock-opt-main", opt.label));

      if (opt.isCustom && draft.editingCustom) {
        const wrap = el("div", "dock-custom-wrap");
        const input = el("input", "dock-custom-input");
        input.type = "text";
        input.placeholder = "输入自定义回答…";
        input.value = draft.customInputs[draft.qIdx];
        input.addEventListener("compositionstart", () => { state.imeComposing = true; });
        input.addEventListener("compositionend", () => { state.imeComposing = false; });
        input.addEventListener("input", () => {
          draft.customInputs[draft.qIdx] = input.value;
          if (!q.multiple && input.value.trim() !== "") {
            draft.answers[draft.qIdx].clear();
          }
          if (isQuestionAnswered(draft, draft.qIdx)) {
            draft.missingHighlight.delete(draft.qIdx);
            draft.validationMessage = "";
          }
        });
        input.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !state.imeComposing && !ev.isComposing) {
            ev.preventDefault();
            ev.stopPropagation();
            if (!isQuestionAnswered(draft, draft.qIdx)) {
              draft.validationMessage = `第 ${draft.qIdx + 1} 题尚未作答，请输入内容或选择其他选项。`;
              draft.missingHighlight.add(draft.qIdx);
              renderPromptDock();
              return;
            }
            if (draft.qIdx + 1 < draft.questions.length) {
              moveToQuestion(draft.qIdx + 1);
            } else {
              trySubmitQuestionAnswers();
            }
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            draft.editingCustom = false;
            renderPromptDock();
          }
        });
        wrap.append(input);
        content.append(wrap);
        setTimeout(() => input.focus(), 0);
      } else if (opt.description) {
        content.append(el("div", "dock-opt-desc", opt.description));
      }
      row.append(indicator, content);

      row.addEventListener("click", (ev) => {
        if (typeof HTMLInputElement !== "undefined" && ev.target instanceof HTMLInputElement) return;
        state.dockSelectedIdx = i;
        confirmQuestionOption(i);
      });
      optList.append(row);
    }
    dock.append(optList);

    if (draft.validationMessage) {
      dock.append(el("div", "dock-validation-banner", draft.validationMessage));
    }

    const totalCount = draft.questions.length;
    const missing = getUnansweredQuestionIndices(draft);
    const answeredCount = totalCount - missing.length;
    const progressText = totalCount > 1
      ? `已答 ${answeredCount}/${totalCount} 题${missing.length > 0 ? ` · 未答第 ${missing.map((i) => i + 1).join("、")} 题` : " · 可提交"}`
      : answeredCount > 0 ? "已作答 · 可提交" : "请选择或输入回答";

    const foot = el("div", "dock-footer");
    foot.append(el("span", "dock-footer-note", progressText));
    const btns = el("div", "dock-footer-actions");
    const cancelBtn = el("button", "tui-btn small", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => void submitQuestionAnswers(true));
    btns.append(cancelBtn);

    if (draft.qIdx > 0) {
      const prevBtn = el("button", "tui-btn small", "上一题");
      prevBtn.type = "button";
      prevBtn.addEventListener("click", () => moveToQuestion(draft.qIdx - 1));
      btns.append(prevBtn);
    }

    const isLast = draft.qIdx + 1 >= totalCount;
    const primaryBtn = el("button", "tui-btn primary small", isLast ? "提交回答" : "下一题");
    primaryBtn.type = "button";
    primaryBtn.addEventListener("click", () => {
      if (!isLast) {
        moveToQuestion(draft.qIdx + 1);
      } else {
        trySubmitQuestionAnswers();
      }
    });
    btns.append(primaryBtn);
    foot.append(btns);
    dock.append(foot);
  }
}

export function handlePromptDockKey(ev) {
  if (!hasActiveDock() || state.modal) return false;
  if (typeof document !== "undefined" && document.activeElement?.classList?.contains("dock-custom-input")) return false;

  const opts = getCurrentDockOptions();
  if (opts.length === 0) return false;

  if (ev.key === "ArrowUp") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx - 1 + opts.length) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    state.dockSelectedIdx = (state.dockSelectedIdx + 1) % opts.length;
    renderPromptDock();
    return true;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) void submitApprovalDecision("deny");
    else void submitQuestionAnswers(true);
    return true;
  }
  if (state.questionDraft && ev.key === "Tab") {
    const total = state.questionDraft.questions.length;
    if (total > 1) {
      ev.preventDefault();
      moveToQuestion((state.questionDraft.qIdx + (ev.shiftKey ? -1 : 1) + total) % total);
      return true;
    }
  }
  if (state.questionDraft && ev.key === " ") {
    const q = state.questionDraft.questions[state.questionDraft.qIdx];
    const opt = opts[state.dockSelectedIdx];
    if (q.multiple && opt && !opt.isCustom) {
      ev.preventDefault();
      confirmQuestionOption(state.dockSelectedIdx);
      return true;
    }
  }
  if (ev.key === "Enter" && !state.imeComposing) {
    ev.preventDefault();
    if (state.pendingApprovals.length > 0) {
      void submitApprovalDecision(opts[state.dockSelectedIdx].id);
    } else {
      const draft = state.questionDraft;
      const q = draft.questions[draft.qIdx];
      const opt = opts[state.dockSelectedIdx];
      if (q.multiple && isQuestionAnswered(draft, draft.qIdx) && !opt?.isCustom) {
        if (draft.qIdx + 1 < draft.questions.length) {
          moveToQuestion(draft.qIdx + 1);
        } else {
          trySubmitQuestionAnswers();
        }
      } else {
        confirmQuestionOption(state.dockSelectedIdx);
      }
    }
    return true;
  }
  if (state.questionDraft && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
    const total = state.questionDraft.questions.length;
    if (total > 1) {
      ev.preventDefault();
      moveToQuestion((state.questionDraft.qIdx + (ev.key === "ArrowRight" ? 1 : -1) + total) % total);
      return true;
    }
  }
  if (/^[1-9]$/.test(ev.key)) {
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < opts.length) {
      ev.preventDefault();
      state.dockSelectedIdx = idx;
      if (state.pendingApprovals.length > 0) void submitApprovalDecision(opts[idx].id);
      else confirmQuestionOption(idx);
      return true;
    }
  }
  return false;
}
