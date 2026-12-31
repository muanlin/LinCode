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
  const firstQ = qItem.questions[0];
  state.questionDraft = {
    questionId: qItem.questionId,
    questions: qItem.questions,
    qIdx: 0,
    answers: qItem.questions.map(() => new Set()),
    customInputs: qItem.questions.map(() => ""),
    editingCustom: Boolean(firstQ && firstQ.options.length === 0 && firstQ.allowCustom !== false),
    submitting: false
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

function isImeEvent(ev) {
  return Boolean(state.imeComposing || ev?.isComposing || ev?.keyCode === 229);
}

function hasSelectedSkipValidation(draft) {
  if (!draft) return false;
  const q = draft.questions[draft.qIdx];
  const selected = draft.answers[draft.qIdx];
  if (!q || !selected || selected.size === 0) return false;
  return q.options.some((o) => o.skipValidation === true && selected.has(o.label));
}

function canProceedCurrentQuestion(draft) {
  return Boolean(draft && !draft.submitting && isQuestionAnswered(draft, draft.qIdx));
}

function getPreferredSelectedIdx(draft, qIdx) {
  const q = draft?.questions?.[qIdx];
  if (!q) return 0;
  const selected = draft.answers[qIdx];
  if (selected && selected.size > 0) {
    const hit = q.options.findIndex((o) => selected.has(o.label));
    if (hit !== -1) return hit;
  }
  const custom = typeof draft.customInputs[qIdx] === "string" ? draft.customInputs[qIdx].trim() : "";
  if (custom !== "" && q.allowCustom !== false) {
    return q.options.length;
  }
  return 0;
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
  if (!draft || draft.submitting) return;
  draft.submitting = true;
  const payload = cancelled ? null : buildQuestionSubmissionPayload(draft);
  try {
    await post(`/api/questions/${encodeURIComponent(draft.questionId)}/answer`, { answers: payload });
  } catch (err) {
    draft.submitting = false;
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
  const targetQ = draft.questions[clamped];
  draft.qIdx = clamped;
  draft.editingCustom = Boolean(targetQ && targetQ.options.length === 0 && targetQ.allowCustom !== false);
  state.dockSelectedIdx = getPreferredSelectedIdx(draft, clamped);
  renderPromptDock();
}

function moveToPrevQuestion() {
  const draft = state.questionDraft;
  if (!draft || draft.qIdx <= 0) return;
  moveToQuestion(draft.qIdx - 1);
}

function trySubmitQuestionAnswers(options = {}) {
  const draft = state.questionDraft;
  if (!draft) return;
  const bypassValidation = options.bypassValidation === true;
  if (!bypassValidation) {
    const missing = getUnansweredQuestionIndices(draft);
    if (missing.length > 0) {
      moveToQuestion(missing[0]);
      return;
    }
  }
  void submitQuestionAnswers(false);
}

function proceedCurrentQuestion() {
  const draft = state.questionDraft;
  if (!canProceedCurrentQuestion(draft)) return false;
  if (hasSelectedSkipValidation(draft)) {
    trySubmitQuestionAnswers({ bypassValidation: true });
    return true;
  }
  if (draft.qIdx + 1 < draft.questions.length) {
    moveToQuestion(draft.qIdx + 1);
    return true;
  }
  trySubmitQuestionAnswers();
  return true;
}

function selectQuestionOption(idx) {
  const draft = state.questionDraft;
  if (!draft || draft.submitting) return;
  const q = draft.questions[draft.qIdx];
  const opts = getCurrentDockOptions();
  const opt = opts[idx];
  if (!opt) return;

  if (opt.isCustom) {
    draft.editingCustom = true;
    if (!q.multiple) {
      draft.answers[draft.qIdx].clear();
    }
    renderPromptDock();
    return;
  }

  if (q.multiple) {
    if (draft.answers[draft.qIdx].has(opt.label)) draft.answers[draft.qIdx].delete(opt.label);
    else draft.answers[draft.qIdx].add(opt.label);
    renderPromptDock();
    return;
  }

  draft.answers[draft.qIdx] = new Set([opt.label]);
  draft.customInputs[draft.qIdx] = "";
  draft.editingCustom = false;
  if (!opt.skipValidation && draft.qIdx + 1 < draft.questions.length) {
    moveToQuestion(draft.qIdx + 1);
    return;
  }
  renderPromptDock();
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

  // 2. 渲染 tool-question 逐题提问面板
  if (state.pendingQuestions.length > 0) {
    const qItem = state.pendingQuestions[0];
    if (!state.questionDraft || state.questionDraft.questionId !== qItem.questionId) {
      initQuestionDraft(qItem);
    }
    const draft = state.questionDraft;
    const q = draft.questions[draft.qIdx];
    const opts = getCurrentDockOptions();
    const totalCount = draft.questions.length;
    const isLast = draft.qIdx + 1 >= totalCount;
    state.dockSelectedIdx = Math.max(0, Math.min(opts.length - 1, state.dockSelectedIdx));

    dock.className = "prompt-dock kind-question";
    const headRow = el("div", "dock-header-row");
    const headLeft = el("div", "dock-header-left");
    if (draft.qIdx > 0) {
      const backBtn = el("button", "icon-btn small dock-back-btn", "←");
      backBtn.type = "button";
      backBtn.title = "返回上一题";
      backBtn.setAttribute?.("aria-label", "返回上一题");
      backBtn.addEventListener("click", () => moveToPrevQuestion());
      headLeft.append(backBtn);
    }
    headLeft.append(el("span", "dock-header-title", q.header || "问题确认"));
    if (totalCount > 1) {
      headLeft.append(el("span", "dock-progress", `${draft.qIdx + 1}/${totalCount}`));
    }
    headRow.append(headLeft);

    const closeBtn = el("button", "icon-btn small dock-close-btn", "×");
    closeBtn.type = "button";
    closeBtn.title = "取消 (Esc)";
    closeBtn.setAttribute?.("aria-label", "取消");
    closeBtn.addEventListener("click", () => void submitQuestionAnswers(true));
    headRow.append(closeBtn);
    dock.append(headRow);

    dock.append(el("div", "dock-prompt", q.question));

    const optList = el("div", "dock-options");
    const renderedRows = [];
    const primaryBtn = el("button", "tui-btn primary small dock-primary-btn", "");
    primaryBtn.type = "button";

    const syncLiveControls = (inputVal) => {
      if (typeof inputVal === "string") {
        draft.customInputs[draft.qIdx] = inputVal;
        if (!q.multiple && inputVal.trim() !== "") {
          draft.answers[draft.qIdx].clear();
        }
      }
      for (const item of renderedRows) {
        const isChecked = item.opt.isCustom
          ? draft.customInputs[draft.qIdx].trim() !== ""
          : draft.answers[draft.qIdx].has(item.opt.label);
        item.row.classList.toggle("active", isChecked);
        item.indicator.textContent = isChecked ? "✓" : "";
      }
      primaryBtn.disabled = !canProceedCurrentQuestion(draft);
      primaryBtn.textContent = isLast || hasSelectedSkipValidation(draft) ? "提交" : "下一题";
    };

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
        input.addEventListener("compositionend", () => {
          state.imeComposing = false;
          syncLiveControls(input.value);
        });
        input.addEventListener("input", () => {
          syncLiveControls(input.value);
        });
        input.addEventListener("keydown", (ev) => {
          if (isImeEvent(ev)) return;
          if (ev.key === "Enter") {
            ev.preventDefault();
            ev.stopPropagation();
            proceedCurrentQuestion();
          } else if (ev.key === "Tab") {
            ev.preventDefault();
            ev.stopPropagation();
            if (ev.shiftKey) moveToPrevQuestion();
            else if (draft.qIdx + 1 < totalCount) proceedCurrentQuestion();
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            ev.stopPropagation();
            if (q.options.length === 0) {
              void submitQuestionAnswers(true);
            } else {
              draft.editingCustom = false;
              renderPromptDock();
            }
          }
        });
        wrap.append(input);
        content.append(wrap);
        setTimeout(() => input.focus(), 0);
      } else if (opt.isCustom && draft.customInputs[draft.qIdx].trim() !== "") {
        content.append(el("div", "dock-opt-desc", draft.customInputs[draft.qIdx].trim()));
      } else if (opt.description) {
        content.append(el("div", "dock-opt-desc", opt.description));
      }
      row.append(indicator, content);
      renderedRows.push({ opt, row, indicator });

      row.addEventListener("click", (ev) => {
        if (typeof HTMLInputElement !== "undefined" && ev.target instanceof HTMLInputElement) return;
        state.dockSelectedIdx = i;
        selectQuestionOption(i);
      });
      optList.append(row);
    }
    dock.append(optList);

    const foot = el("div", "dock-footer");
    const btns = el("div", "dock-footer-actions");
    primaryBtn.textContent = isLast || hasSelectedSkipValidation(draft) ? "提交" : "下一题";
    primaryBtn.disabled = !canProceedCurrentQuestion(draft);
    primaryBtn.addEventListener("click", () => {
      proceedCurrentQuestion();
    });
    btns.append(primaryBtn);
    foot.append(btns);
    dock.append(foot);
  }
}

export function handlePromptDockKey(ev) {
  if (!hasActiveDock() || state.modal) return false;
  if (state.questionDraft && isImeEvent(ev)) return false;

  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  if (activeEl?.classList?.contains("dock-custom-input")) return false;
  if (
    state.questionDraft &&
    (ev.key === "Enter" || ev.key === " ") &&
    (activeEl?.classList?.contains("dock-back-btn") || activeEl?.classList?.contains("dock-close-btn"))
  ) {
    return false;
  }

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
  if (state.questionDraft) {
    const draft = state.questionDraft;
    if (ev.key === "ArrowLeft" || (ev.key === "Tab" && ev.shiftKey)) {
      ev.preventDefault();
      moveToPrevQuestion();
      return true;
    }
    if (ev.key === "ArrowRight" || ev.key === "Tab") {
      ev.preventDefault();
      if (draft.qIdx + 1 < draft.questions.length && isQuestionAnswered(draft, draft.qIdx)) {
        moveToQuestion(draft.qIdx + 1);
      }
      return true;
    }
    if (ev.key === " ") {
      ev.preventDefault();
      selectQuestionOption(state.dockSelectedIdx);
      return true;
    }
    if (ev.key === "Enter") {
      ev.preventDefault();
      const opt = opts[state.dockSelectedIdx];
      if (opt?.isCustom && !isQuestionAnswered(draft, draft.qIdx)) {
        selectQuestionOption(state.dockSelectedIdx);
      } else if (canProceedCurrentQuestion(draft)) {
        proceedCurrentQuestion();
      }
      return true;
    }
    if (/^[1-9]$/.test(ev.key)) {
      const idx = Number(ev.key) - 1;
      if (idx >= 0 && idx < opts.length) {
        ev.preventDefault();
        state.dockSelectedIdx = idx;
        selectQuestionOption(idx);
        return true;
      }
    }
    return false;
  }
  if (ev.key === "Enter" && !state.imeComposing) {
    ev.preventDefault();
    void submitApprovalDecision(opts[state.dockSelectedIdx].id);
    return true;
  }
  if (/^[1-9]$/.test(ev.key)) {
    const idx = Number(ev.key) - 1;
    if (idx >= 0 && idx < opts.length) {
      ev.preventDefault();
      state.dockSelectedIdx = idx;
      void submitApprovalDecision(opts[idx].id);
      return true;
    }
  }
  return false;
}
