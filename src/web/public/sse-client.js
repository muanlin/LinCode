/**
 * LinCode Web UI - SSE 连接、重连与前后台事件分发 (sse-client.js)
 */

import { formatArgsPreview, parseJsonObject } from "./formatters.js";
import { $, showToast } from "./markdown.js";
import { openClarifierModal, openTeamModal, refreshSubagentsQuiet } from "./modals.js";
import { initQuestionDraft, renderPromptDock } from "./prompt-dock.js";
import { getActiveSettingsTab, isModelsSubviewOpen, renderSettingsPanel } from "./settings-panel.js";
import { api, clearToken, post, state } from "./state.js";
import {
  patchLiveToolProgress,
  patchStreamingAssistantText,
  patchStreamingReasoningText,
  renderTranscript,
  scheduleTranscriptRender,
  scrollTimelineToBottom
} from "./transcript.js";
import { handleUpdaterSseEvent, refreshUpdaterStatusQuiet } from "./updater-client.js";

const hooks = {
  onRefreshModels: async () => {},
  onRefreshPlugins: async () => {},
  onRefreshSessions: async () => {},
  onRefreshState: async () => {},
  onRenderHeaderAndMeta: () => {},
  onRenderSidebar: () => {},
  onRenderOverviewTelemetry: () => {},
  onRenderSessionDrawer: () => {},
  onRenderModelPopupIfOpen: () => {},
  onSetConnection: () => {},
  onSetRunning: () => {},
  onSetWelcomeNotice: () => {},
  onSyncDesktopRunningState: () => {},
  onSyncPendingDock: () => {},
  onSyncViewMode: () => {},
  isSwitchingSession: () => false
};

export function configureSseClient(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

const SSE_EVENTS = [
  "agent:turn:start", "agent:step:start", "agent:reasoning:delta", "agent:text:delta", "agent:step:end",
  "agent:tool:start", "agent:tool:progress", "agent:tool:end", "agent:artifact:created", "agent:question:answered", "agent:turn:steered", "agent:turn:end",
  "web:turn:error", "context:compacted",
  "approval:pending", "approval:resolved",
  "question:pending", "question:resolved",
  "task:plan:updated", "task:files:updated", "policy:decision",
  "runtime:mode:changed", "runtime:permission:changed", "model:switched",
  "session:switched", "session:forked", "session:deleted", "session:cleared",
  "session:active-deleted", "models:updated", "plugins:changed",
  "subagent:spawned", "subagent:progress", "subagent:completed",
  "subagent:failed", "subagent:cancelled",
  "updater:available", "updater:progress", "updater:updated",
  "clarifier:state:changed", "clarifier:brief:updated",
  "team:updated", "team:task:updated", "team:message:sent"
];

function getOrCreateBgSnapshot(sid) {
  let snap = state.sessionCache.get(sid);
  if (!snap) {
    snap = {
      entries: [],
      sessionTitle: "",
      turnStartMs: Date.now(),
      turnStepTokens: 0,
      sessionTotalTokens: 0,
      sessionElapsedMs: 0,
      lastTokens: 0,
      optimisticTurnPending: false,
      taskPlan: { steps: [], updatedAt: "" },
      fileDiffs: [],
      collapsedToolGroups: new Set(),
      expandedToolGroups: new Set(),
      expandedTurnProcesses: new Set(),
      expandedPlumbingGroups: new Set(),
      expandedDetailBlocks: new Set()
    };
    state.sessionCache.set(sid, snap);
  }
  return snap;
}

function handleBackgroundSseEvent(name, data, evSid) {
  const snap = getOrCreateBgSnapshot(evSid);
  switch (name) {
    case "agent:turn:start":
      state.runningSessionIds.add(evSid);
      snap.turnStartMs = Date.now();
      snap.turnStepTokens = 0;
      if (!snap.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        snap.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      if (snap.optimisticTurnPending) {
        snap.optimisticTurnPending = false;
        const lastUser = [...snap.entries].reverse().find((e) => e.kind === "user" && e.optimistic);
        if (lastUser) {
          lastUser.text = data.userInput ?? lastUser.text;
          lastUser.turnStartMs = snap.turnStartMs;
          delete lastUser.optimistic;
        } else {
          snap.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: snap.turnStartMs });
        }
        if (!snap.entries.some((e) => e.kind === "thinking")) {
          snap.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
        }
      } else {
        snap.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: snap.turnStartMs });
        snap.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      }
      hooks.onRenderSessionDrawer();
      hooks.onSyncDesktopRunningState();
      void hooks.onRefreshSessions();
      break;
    case "agent:text:delta": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...snap.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      const last = snap.entries[snap.entries.length - 1];
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
      } else {
        snap.entries.push({ kind: "assistant", step: data.step, text: data.delta ?? "" });
      }
      break;
    }
    case "agent:reasoning:delta": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const now = Date.now();
      const last = snap.entries[snap.entries.length - 1];
      if (last && last.kind === "reasoning" && last.step === data.step) {
        last.text += data.delta ?? "";
        last.endedAt = now;
      } else {
        snap.entries.push({ kind: "reasoning", step: data.step, text: data.delta ?? "", startedAt: now, endedAt: now });
      }
      break;
    }
    case "agent:step:end":
      if (data.usage?.totalTokens) {
        snap.turnStepTokens = (snap.turnStepTokens || 0) + data.usage.totalTokens;
      }
      if (data.phase) {
        const target = [...snap.entries].reverse().find(
          (e) => e.kind === "assistant" && e.step === data.step
        );
        if (target) target.phase = data.phase;
      }
      break;
    case "agent:tool:start": {
      snap.entries = snap.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...snap.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      snap.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        visibility: data.visibility,
        category: data.category,
        display: data.display,
        progress: null,
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      break;
    }
    case "agent:tool:progress": {
      const target = [...snap.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.progress = {
          stage: data.stage,
          message: data.message,
          current: data.current,
          total: data.total,
          percent: data.percent,
          elapsedMs: data.elapsedMs
        };
      }
      break;
    }
    case "agent:tool:end": {
      const target = [...snap.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        target.visibility = data.visibility ?? target.visibility;
        target.category = data.category ?? target.category;
        target.outcome = data.outcome;
        target.errorSummary = data.errorSummary;
        target.progress = null;
        if (data.display) {
          target.display = { ...(target.display ?? {}), ...data.display };
        }
        target.subagentReceipt = parseJsonObject(target.fullOutput)?.subagentReceipt;
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      break;
    }
    case "agent:artifact:created":
      if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
        snap.entries.push({
          kind: "artifact",
          callId: data.callId,
          toolName: data.toolName,
          artifacts: data.artifacts
        });
      }
      break;
    case "agent:question:answered":
      if (data.content) {
        snap.entries.push({ kind: "note", level: "", text: data.content });
      }
      break;
    case "agent:turn:steered":
      if (data.content) {
        snap.entries.push({ kind: "user", text: data.content });
      }
      break;
    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        snap.entries.push({ kind: "note", level: "warn", text: `⚠ 策略拦截 [${data.toolName}]: ${data.reason}` });
      }
      break;
    case "agent:turn:end":
    case "web:turn:error": {
      state.runningSessionIds.delete(evSid);
      const savedDraft = snap.draftText ?? "";
      if (savedDraft) {
        state.sessionCache.set(evSid, { draftText: savedDraft });
      } else {
        state.sessionCache.delete(evSid);
      }
      hooks.onRenderSessionDrawer();
      hooks.onSyncDesktopRunningState();
      void hooks.onRefreshSessions();
      break;
    }
    case "task:plan:updated":
      snap.taskPlan = data;
      break;
    case "task:files:updated":
      snap.fileDiffs = Array.isArray(data) ? data : (data.files ?? []);
      break;
    default:
      break;
  }
}

function handleSseEvent(name, data) {
  const evSid = data && typeof data === "object" && !Array.isArray(data) && typeof data.sessionId === "string"
    ? data.sessionId
    : undefined;
  if (name === "approval:pending") {
    if (!state.allPendingApprovals.some((a) => a.approvalId === data.approvalId)) {
      state.allPendingApprovals = [...(state.allPendingApprovals ?? []), data];
    }
    if (evSid) state.pendingApprovalSessionIds.add(evSid);
    if (!evSid || evSid === state.sessionId) {
      if (!state.pendingApprovals.some((a) => a.approvalId === data.approvalId)) {
        state.pendingApprovals.push(data);
        state.dockSelectedIdx = 0;
        hooks.onSyncViewMode();
      }
    }
    hooks.onRenderSessionDrawer();
    return;
  }
  if (name === "approval:resolved") {
    state.allPendingApprovals = (state.allPendingApprovals ?? []).filter((a) => a.approvalId !== data.approvalId);
    if (evSid && !state.allPendingApprovals.some((a) => a.sessionId === evSid)) {
      state.pendingApprovalSessionIds.delete(evSid);
    }
    if (!evSid || evSid === state.sessionId) {
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.approvalId !== data.approvalId);
      state.dockSelectedIdx = 0;
      if (data.reason !== "session_memory") {
        state.entries.push({ kind: "note", level: "", text: `ℹ 审批已${data.approved ? "批准" : "拒绝"}（${data.reason}）` });
      }
      renderTranscript();
    }
    hooks.onRenderSessionDrawer();
    return;
  }
  if (name === "question:pending") {
    if (!state.allPendingQuestions.some((q) => q.questionId === data.questionId)) {
      state.allPendingQuestions = [...(state.allPendingQuestions ?? []), data];
    }
    if (evSid) state.pendingQuestionSessionIds.add(evSid);
    if (!evSid || evSid === state.sessionId) {
      if (!state.pendingQuestions.some((q) => q.questionId === data.questionId)) {
        state.pendingQuestions.push(data);
        if (!state.questionDraft || state.questionDraft.questionId !== data.questionId) {
          initQuestionDraft(data);
        }
        hooks.onSyncViewMode();
      }
    }
    hooks.onRenderSessionDrawer();
    return;
  }
  if (name === "question:resolved") {
    state.allPendingQuestions = (state.allPendingQuestions ?? []).filter((q) => q.questionId !== data.questionId);
    if (evSid && !state.allPendingQuestions.some((q) => q.sessionId === evSid)) {
      state.pendingQuestionSessionIds.delete(evSid);
    }
    if (!evSid || evSid === state.sessionId) {
      state.pendingQuestions = state.pendingQuestions.filter((q) => q.questionId !== data.questionId);
      if (state.questionDraft?.questionId === data.questionId) state.questionDraft = null;
      hooks.onSyncPendingDock();
      hooks.onSyncViewMode();
    }
    hooks.onRenderSessionDrawer();
    return;
  }
  if (
    evSid &&
    evSid !== state.sessionId &&
    (name.startsWith("agent:") || name === "web:turn:error" || name === "task:plan:updated" || name === "task:files:updated" || name === "policy:decision")
  ) {
    handleBackgroundSseEvent(name, data, evSid);
    return;
  }

  switch (name) {
    case "agent:turn:start":
      state.turnStartMs = Date.now();
      state.turnStepTokens = 0;
      hooks.onSetRunning(true);
      hooks.onSetWelcomeNotice("");
      if (!state.sessionTitle && data.userInput) {
        const line = String(data.userInput).replace(/\s+/g, " ").trim();
        state.sessionTitle = line.length > 36 ? `${line.slice(0, 33)}...` : line;
      }
      if (state.optimisticTurnPending) {
        state.optimisticTurnPending = false;
        const lastUser = [...state.entries].reverse().find((e) => e.kind === "user" && e.optimistic);
        if (lastUser) {
          lastUser.text = data.userInput ?? lastUser.text;
          lastUser.turnStartMs = state.turnStartMs;
          delete lastUser.optimistic;
        } else {
          state.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: state.turnStartMs });
        }
        if (!state.entries.some((e) => e.kind === "thinking")) {
          state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
        }
      } else {
        state.entries.push({ kind: "user", text: data.userInput ?? "", turnStartMs: state.turnStartMs });
        state.entries.push({ kind: "thinking", text: "⟳ 正在请求模型..." });
      }
      state.userScrolledUp = false;
      renderTranscript();
      hooks.onRenderSidebar();
      void hooks.onRefreshSessions();
      break;

    case "agent:text:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...state.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      const last = state.entries[state.entries.length - 1];
      let fullText;
      if (last && last.kind === "assistant" && last.step === data.step) {
        last.text += data.delta ?? "";
        fullText = last.text;
      } else {
        fullText = data.delta ?? "";
        state.entries.push({ kind: "assistant", step: data.step, text: fullText });
      }
      // 增量补丁保持工具分组按钮 DOM 稳定，流式期间鼠标仍可点击展开/收起
      if (!patchStreamingAssistantText(data.step, fullText)) {
        scheduleTranscriptRender();
      }
      break;
    }

    case "agent:reasoning:delta": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const now = Date.now();
      const last = state.entries[state.entries.length - 1];
      let fullReasoning;
      if (last && last.kind === "reasoning" && last.step === data.step) {
        last.text += data.delta ?? "";
        last.endedAt = now;
        fullReasoning = last.text;
      } else {
        fullReasoning = data.delta ?? "";
        state.entries.push({ kind: "reasoning", step: data.step, text: fullReasoning, startedAt: now, endedAt: now });
      }
      if (!patchStreamingReasoningText(data.step, fullReasoning)) {
        scheduleTranscriptRender();
      }
      break;
    }

    case "agent:step:end": {
      if (data.usage?.totalTokens) {
        state.turnStepTokens = (state.turnStepTokens || 0) + data.usage.totalTokens;
        hooks.onRenderOverviewTelemetry();
      }
      if (data.phase) {
        const target = [...state.entries].reverse().find(
          (e) => e.kind === "assistant" && e.step === data.step
        );
        if (target && target.phase !== data.phase) {
          target.phase = data.phase;
          scheduleTranscriptRender();
        }
      }
      break;
    }

    case "agent:tool:start": {
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      const prevReasoning = [...state.entries].reverse().find((e) => e.kind === "reasoning" && !e.endedAt);
      if (prevReasoning) prevReasoning.endedAt = Date.now();
      state.entries.push({
        kind: "tool",
        callId: data.callId,
        name: data.name,
        rawArguments: data.rawArguments ?? "",
        argsPreview: formatArgsPreview(data.rawArguments ?? ""),
        visibility: data.visibility,
        category: data.category,
        display: data.display,
        progress: null,
        status: "running",
        startedAt: Date.now(),
        collapsed: true
      });
      renderTranscript();
      break;
    }

    case "agent:tool:progress": {
      const target = [...state.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.progress = {
          stage: data.stage,
          message: data.message,
          current: data.current,
          total: data.total,
          percent: data.percent,
          elapsedMs: data.elapsedMs
        };
        if (!patchLiveToolProgress(data.callId, target.progress)) {
          scheduleTranscriptRender();
        }
      }
      break;
    }

    case "agent:tool:end": {
      const target = [...state.entries].reverse().find((e) => e.kind === "tool" && e.callId === data.callId);
      if (target) {
        target.status = data.ok ? "ok" : "error";
        target.elapsedMs = target.startedAt ? Date.now() - target.startedAt : undefined;
        target.fullOutput = data.fullOutput ?? data.outputPreview ?? "";
        target.visibility = data.visibility ?? target.visibility;
        target.category = data.category ?? target.category;
        target.outcome = data.outcome;
        target.errorSummary = data.errorSummary;
        target.progress = null;
        if (data.display) {
          target.display = { ...(target.display ?? {}), ...data.display };
        }
        target.subagentReceipt = parseJsonObject(target.fullOutput)?.subagentReceipt;
        const compact = target.fullOutput.replace(/\r?\n/g, " ⏎ ").trim();
        target.resultPreview = compact.length > 72 ? `${compact.slice(0, 69)}...` : (compact || "done");
      }
      renderTranscript();
      break;
    }

    case "agent:artifact:created":
      if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
        state.entries.push({
          kind: "artifact",
          callId: data.callId,
          toolName: data.toolName,
          artifacts: data.artifacts
        });
        renderTranscript();
      }
      break;

    case "agent:question:answered":
      if (data.content) {
        state.entries.push({ kind: "note", level: "", text: data.content });
        renderTranscript();
      }
      break;

    case "agent:turn:end": {
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      hooks.onSetRunning(false);
      let turnTokens = data.usage?.totalTokens ?? state.turnStepTokens ?? 0;
      if (turnTokens === 0) {
        // 回合被提前取消且服务端未返回 usage 时，按本轮已输出字符数估算 token 消耗（避免显示 0）
        const lastUserIdx = state.entries.findLastIndex((e) => e.kind === "user");
        const turnEntries = lastUserIdx >= 0 ? state.entries.slice(lastUserIdx + 1) : state.entries;
        const streamedChars = turnEntries.reduce((acc, e) => {
          if (e.kind === "reasoning" || e.kind === "assistant") return acc + String(e.text || "").length;
          return acc;
        }, 0);
        if (streamedChars > 0) turnTokens = Math.max(1, Math.ceil(streamedChars / 2.5));
      }
      state.sessionTotalTokens = (state.sessionTotalTokens || 0) + turnTokens;
      state.lastTokens = state.sessionTotalTokens;
      state.turnStepTokens = 0;
      const elapsedMs = Math.max(0, Date.now() - (state.turnStartMs || Date.now()));
      state.turnStartMs = 0;
      state.lastTurnElapsedMs = elapsedMs;
      state.sessionElapsedMs = (state.sessionElapsedMs || 0) + elapsedMs;
      const elapsedSec = (elapsedMs / 1000).toFixed(2);
      state.entries.push({
        kind: "turn_summary",
        elapsedMs,
        elapsedSec,
        summary: {
          mode: state.mode,
          status: data.status,
          steps: data.steps ?? 0,
          toolCallsExecuted: data.toolCallsExecuted ?? 0,
          usage: data.usage,
          endReason: data.endReason
        }
      });
      if (data.status === "error" && data.error) {
        state.entries.push({ kind: "note", level: "error", text: `回合异常: ${data.error}` });
      }
      const endStatusLabel =
        data.status === "completed" ? "已完成"
          : data.status === "cancelled" ? "已取消"
            : data.status === "partial" ? "部分完成"
            : data.status === "blocked" ? "已阻断"
            : data.status === "error" ? "执行异常"
              : (data.status || "已完成");
      renderTranscript();
      hooks.onRenderSidebar();
      void hooks.onRefreshSessions();
      break;
    }

    case "web:turn:error":
      state.optimisticTurnPending = false;
      state.entries = state.entries.filter((e) => e.kind !== "thinking");
      hooks.onSetRunning(false);
      if (data.error) {
        state.entries.push({ kind: "note", level: "error", text: `执行错误: ${data.error}` });
        renderTranscript();
      }
      break;

    case "agent:turn:steered":
      if (data.content) {
        state.entries.push({ kind: "user", text: data.content });
        renderTranscript();
      }
      break;

    case "context:compacted":
      showToast(`上下文已压缩 (${data.beforeTokens ?? ""}→${data.afterTokens ?? ""} tokens)`);
      void hooks.onRefreshState();
      break;

    case "policy:decision":
      if (data.decision === "deny" && data.reason) {
        state.entries.push({ kind: "note", level: "warn", text: `策略拦截 [${data.toolName}]: ${data.reason}` });
        renderTranscript();
      }
      break;

    case "task:plan:updated":
      state.taskPlan = data;
      hooks.onRenderSidebar();
      break;

    case "task:files:updated":
      state.fileDiffs = Array.isArray(data) ? data : (data?.files ?? []);
      if (state.fileDiffs.length > 0) state.selectedFileIndex = 0;
      hooks.onRenderSidebar();
      break;

    case "runtime:mode:changed":
      state.mode = data.mode;
      hooks.onRenderHeaderAndMeta();
      break;

    case "runtime:permission:changed":
      state.permissionMode = data.permissionMode;
      hooks.onRenderHeaderAndMeta();
      break;

    case "model:switched":
      void hooks.onRefreshModels().then(() => {
        if (
          !$("settings-modal")?.classList.contains("hidden") &&
          getActiveSettingsTab() === "models" &&
          !isModelsSubviewOpen()
        ) {
          renderSettingsPanel("models");
        }
      });
      break;

    case "session:switched":
    case "session:forked":
      void hooks.onRefreshSessions();
      if (!hooks.isSwitchingSession()) {
        void hooks.onRefreshState();
      }
      break;

    case "session:deleted":
    case "session:active-deleted": {
      const removedId = name === "session:active-deleted" ? data?.oldSessionId : data?.sessionId;
      if (removedId) {
        state.sessionCache.delete(removedId);
        state.runningSessionIds.delete(removedId);
        state.pendingApprovalSessionIds.delete(removedId);
        state.pendingQuestionSessionIds.delete(removedId);
        state.allPendingApprovals = (state.allPendingApprovals ?? []).filter((a) => a.sessionId !== removedId);
        state.allPendingQuestions = (state.allPendingQuestions ?? []).filter((q) => q.sessionId !== removedId);
      }
      void hooks.onRefreshSessions();
      if (!hooks.isSwitchingSession()) {
        void hooks.onRefreshState();
      }
      break;
    }

    case "session:cleared":
      void hooks.onRefreshSessions();
      void hooks.onRefreshState();
      break;

    case "models:updated":
      void hooks.onRefreshModels().then(() => {
        hooks.onRenderModelPopupIfOpen();
        if (
          !$("settings-modal")?.classList.contains("hidden") &&
          getActiveSettingsTab() === "models" &&
          !isModelsSubviewOpen()
        ) {
          renderSettingsPanel("models");
        }
        showToast("检测到配置文件更新，已自动刷新模型");
      });
      void hooks.onRefreshState();
      break;

    case "plugins:changed":
      void hooks.onRefreshPlugins();
      void hooks.onRefreshState();
      break;

    case "subagent:spawned": {
      if (data.ownerSessionId != null && data.ownerSessionId !== state.sessionId) break;
      const idx = state.subagents.findIndex((r) => r.runId === data.runId);
      const entry = {
        runId: data.runId,
        ownerSessionId: data.ownerSessionId,
        startedAt: data.startedAt,
        role: data.role || "subagent",
        backend: data.backend || "builtin",
        mode: data.mode || "isolated",
        depth: data.depth ?? 1,
        task: "",
        status: "running",
        steps: 0,
        toolCallsExecuted: 0
      };
      if (idx >= 0) Object.assign(state.subagents[idx], entry);
      else state.subagents.push(entry);
      hooks.onRenderSidebar();
      void refreshSubagentsQuiet();
      break;
    }

    case "subagent:progress": {
      if (data.ownerSessionId != null && data.ownerSessionId !== state.sessionId) break;
      if (data.budget) state.subagentBudget = data.budget;
      const target = state.subagents.find((r) => r.runId === data.runId);
      if (target) {
        if (data.progressTokens != null) target.progressTokens = data.progressTokens;
        target.tokensPartial = data.tokensPartial;
        if (typeof data.message === "string") target.lastProgress = data.message;
        if (typeof data.steps === "number") target.steps = data.steps;
        if (typeof data.toolCallsExecuted === "number") target.toolCallsExecuted = data.toolCallsExecuted;
        hooks.onRenderSidebar();
      } else if (data.budget) {
        hooks.onRenderSidebar();
      }
      if (state.modal?.kind === "agents" || state.modal?.kind === "agent-detail") {
        void refreshSubagentsQuiet();
      }
      break;
    }

    case "subagent:completed":
    case "subagent:failed":
    case "subagent:cancelled":
      void refreshSubagentsQuiet();
      break;

    case "team:updated":
    case "team:task:updated":
      if (state.modal?.kind === "team") {
        void openTeamModal(false);
      }
      break;

    case "clarifier:state:changed":
    case "clarifier:brief:updated":
      if (state.modal?.kind === "clarifier") {
        void openClarifierModal(false);
      }
      break;

    case "updater:available":
    case "updater:progress":
    case "updater:updated":
      handleUpdaterSseEvent(name, data);
      break;

    default:
      break;
  }
}

export async function connectSse() {
  clearTimeout(state.reconnectTimer);
  try {
    const { ticket } = await post("/api/auth/sse-ticket");
    state.eventSource?.close();
    const source = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
    state.eventSource = source;
    source.onopen = () => {
      const wasDisconnected = !state.sseConnected;
      state.sseConnected = true;
      hooks.onSetConnection(true);
      if (wasDisconnected) {
        if (state.updaterStatus?.job?.restarting) {
          window.location.reload();
          return;
        }
        void hooks.onRefreshState().catch(() => {});
        void hooks.onRefreshSessions().catch(() => {});
        void refreshUpdaterStatusQuiet();
      }
    };
    source.onerror = () => {
      state.sseConnected = false;
      hooks.onSetConnection(false);
      source.close();
      state.reconnectTimer = setTimeout(connectSse, 2000);
    };
    for (const name of SSE_EVENTS) {
      source.addEventListener(name, (ev) => {
        try {
          handleSseEvent(name, JSON.parse(ev.data));
        } catch {
          /* 忽略非法帧 */
        }
      });
    }
  } catch (err) {
    state.sseConnected = false;
    hooks.onSetConnection(false);
    if (err.status === 401) {
      clearToken();
      $("token-gate").classList.remove("hidden");
      $("token-error").textContent = "令牌无效，请重新输入。";
      return;
    }
    state.reconnectTimer = setTimeout(connectSse, 2000);
  }
}
