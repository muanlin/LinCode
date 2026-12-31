/**
 * LinCode Web UI 业务弹窗集合（与 cli-tui 模态视图逐项对齐）
 */

import {
  buildThinkingSliderStops,
  computeUpdateProgressPercent,
  formatAgentUsage,
  formatModelDisplayName,
  formatRelativeTime,
  formatThinkingLabel,
  getDefaultThinkingLevel,
  resolveEffectiveThinkingLevel,
  resolveUpdateProgressView,
  sortSessionsByTime
} from "./formatters.js";
import { $, el, renderSafeMarkdown, showToast } from "./markdown.js";
import { closeModal, getFilteredModalItems, openModal, renderModal } from "./modal-engine.js";
import { api, post, state } from "./state.js";

const hooks = {
  onRefreshModels: async () => {},
  onRefreshSessions: async () => {},
  onRefreshPlugins: async () => {},
  onReloadCurrentMessages: async () => {},
  onSwitchSession: async () => {},
  onCreateSession: async () => {},
  onRenderSidebar: () => {},
  onUpdateIndicator: () => {}
};

export function configureModals(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") {
      hooks[key] = config[key];
    }
  }
}

export async function openModelsModal(pushHistory = false) {
  await hooks.onRefreshModels();
  const items = [];
  let lastProvider = "";
  for (const entry of state.models) {
    if (entry.providerLabel !== lastProvider) {
      items.push({ id: `__hdr_${entry.providerLabel}`, label: entry.providerLabel, isHeader: true });
      lastProvider = entry.providerLabel;
    }
    const statusBadge = entry.active
      ? "当前"
      : entry.configured
        ? "就绪"
        : `需 ${entry.envNames[0] ?? "API_KEY"}`;
    items.push({
      id: entry.id,
      label: formatModelDisplayName(entry.model),
      description: entry.description,
      badge: statusBadge,
      badgeWarn: !entry.configured && !entry.active,
      entry
    });
  }

  openModal({
    title: "模型切换",
    subtitle: `当前：${formatModelDisplayName(state.currentModel?.name ?? "LinCode")}`,
    size: "medium",
    searchable: true,
    searchPlaceholder: "搜索模型或服务商…",
    emptyText: "暂无可用模型",
    items,
    actions: [
      {
        label: "配置 API Key",
        onClick: (item) => {
          const target = item?.entry ?? state.models.find((e) => e.envNames.length > 0);
          if (!target || target.envNames.length === 0) {
            showToast("当前选中项不需要配置 API Key");
            return;
          }
          openApiKeyModal(target, true);
        }
      },
      {
        label: "思考强度",
        onClick: () => openThinkingModal(true)
      },
      {
        label: "提供商管理",
        onClick: () => openProviderManagerModal(true)
      }
    ],
    onSelect: async (item) => {
      const entry = item.entry;
      if (!entry.configured && entry.envNames.length > 0) {
        openApiKeyModal(entry, true);
        return;
      }
      try {
        await post("/api/models/switch", { presetId: entry.id });
        showToast(`已切换模型为 ${formatModelDisplayName(entry.model)}`);
        await hooks.onRefreshModels();
        if (Array.isArray(entry.thinkingLevels) && entry.thinkingLevels.length > 0) {
          await openThinkingModal(false);
          return;
        }
        closeModal();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export function openApiKeyModal(entry, pushHistory = true) {
  const envName = entry.envNames[0];
  const masked = entry.maskedKey ? `当前: ${entry.maskedKey}` : "当前未配置";
  openModal({
    title: `配置 API Key · ${entry.providerLabel}`,
    subtitle: `${envName} (${masked})`,
    size: "compact",
    inputMode: true,
    maskInput: true,
    inputHint: "",
    inputPlaceholder: "粘贴 API Key…",
    onSubmitInput: async (val) => {
      if (!val.trim()) return;
      try {
        const res = await post("/api/models/key", { envName, apiKey: val.trim() });
        showToast(`已更新 ${res.updatedEnvName} (${res.maskedKey || "已保存"})`);
        await hooks.onRefreshModels();
        closeModal(true);
        if (state.modal?.title?.startsWith("模型切换")) {
          await openModelsModal(false);
        }
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export async function openThinkingModal(pushHistory = false) {
  await hooks.onRefreshModels();
  const supported = state.currentModel?.supportedThinkingLevels ?? [];
  if (supported.length === 0) {
    showToast("当前模型不支持调整思考强度");
    return;
  }
  const choices = buildThinkingSliderStops(supported);
  const defaultLevel = getDefaultThinkingLevel(supported);
  const cur = resolveEffectiveThinkingLevel(state.currentModel?.thinkingLevel, supported);
  openModal({
    title: "思考强度",
    subtitle: formatModelDisplayName(state.currentModel?.name ?? ""),
    size: "compact",
    items: choices.map((lv) => ({
      id: lv,
      label: formatThinkingLabel(lv).text,
      description: lv === defaultLevel ? "默认推荐" : undefined,
      badge: lv === cur ? "当前" : undefined,
      level: lv
    })),
    onSelect: async (item) => {
      try {
        await post("/api/models/thinking", { level: item.level });
        showToast(`已设置 ${item.label}`);
        closeModal();
        await hooks.onRefreshModels();
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

function formatTokenCapacity(value) {
  if (value === undefined || value === null) return "";
  if (value >= 1000000) return `${Math.round(value / 1000000)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

function formatModelCapacity(contextWindow, maxOutputTokens) {
  return [formatTokenCapacity(contextWindow), formatTokenCapacity(maxOutputTokens)]
    .filter(Boolean)
    .join(" · ");
}

function toProviderConfigPayload(provider) {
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
    models: provider.models ?? []
  };
}

export async function openProviderManagerModal(pushHistory = true) {
  await hooks.onRefreshModels();
  const providers = state.modelProviders ?? [];
  openModal({
    title: "提供商管理",
    subtitle: `共 ${providers.length} 个提供商 · 当前：${state.currentModel?.name ?? "未配置模型"}`,
    size: "large",
    items: providers.map((p) => ({
      id: p.id,
      label: p.displayName,
      description: `${p.api} · ${p.baseUrl} · ${p.models.length} 个模型 · Key ${
        p.hasApiKey ? (p.apiKeySource === "stored" ? "已保存" : "环境变量") : "未配置"
      }`,
      badge: p.active ? "当前" : p.builtin ? "内置" : "自定义",
      badgeWarn: !p.hasApiKey,
      provider: p
    })),
    actions: [
      {
        label: "添加提供商",
        onClick: () => openProviderEditorModal(undefined, true)
      },
      {
        label: "编辑选中",
        onClick: (item) => {
          if (item?.provider) openProviderEditorModal(item.provider, true);
        }
      },
      {
        label: "查找可用模型",
        onClick: (item) => {
          const provider =
            item?.provider ??
            providers.find((p) => p.id === state.activeProvider?.providerId) ??
            providers[0];
          if (!provider) {
            showToast("没有可探测的提供商");
            return;
          }
          void openDiscoverModal(provider, true);
        }
      },
      {
        label: "删除/重置",
        danger: true,
        onClick: async (item) => {
          if (!item?.provider) return;
          if (!window.confirm(`确定删除或重置提供商 '${item.provider.displayName}' 吗？`)) return;
          try {
            const res = await api(`/api/models/providers/${encodeURIComponent(item.provider.id)}`, {
              method: "DELETE"
            });
            showToast(
              res.deleted
                ? `已删除或重置 ${item.provider.displayName}`
                : `内置提供商 ${item.provider.displayName} 已是默认配置`
            );
            await hooks.onRefreshModels();
            await openProviderManagerModal(false);
          } catch (err) {
            state.modal.statusMessage = `✗ ${err.message}`;
            renderModal();
          }
        }
      }
    ],
    onSelect: (item) => {
      if (item.provider) openProviderEditorModal(item.provider, true);
    }
  }, pushHistory);
}

export function openProviderEditorModal(provider, pushHistory = true) {
  const isEdit = Boolean(provider);
  const fields = [
    {
      key: "id",
      label: "Provider ID",
      value: provider?.id ?? "",
      placeholder: "例如 my-gateway（小写字母开头）",
      readOnly: isEdit
    },
    {
      key: "displayName",
      label: "显示名称",
      value: provider?.displayName ?? "",
      placeholder: "例如 自建中转站"
    },
    {
      key: "api",
      label: "API 协议",
      type: "select",
      value: provider?.api ?? "openai-completions",
      options: [
        { value: "openai-completions", label: "OpenAI 兼容 (openai-completions)" },
        { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
        { value: "google-generative-ai", label: "Gemini API (google-generative-ai)" }
      ]
    },
    {
      key: "baseUrl",
      label: "Base URL",
      value: provider?.baseUrl ?? "",
      placeholder: "https://gateway.example.com/v1"
    },
    {
      key: "apiKey",
      label: "API Key",
      type: "password",
      value: "",
      placeholder: provider?.maskedApiKey
        ? `当前已配置 ${provider.maskedApiKey}，留空保留`
        : "留空则使用环境变量，或在此粘贴"
    },
    {
      key: "clearApiKey",
      label: "清除已保存的 API Key",
      type: "checkbox",
      value: "false"
    }
  ];

  openModal({
    title: isEdit ? `编辑提供商 · ${provider.displayName}` : "添加提供商",
    subtitle: "",
    size: "medium",
    form: { fields, submitLabel: isEdit ? "保存修改" : "创建并保存" },
    onSubmitForm: async (values) => {
      try {
        const id = String(values.id ?? "").trim();
        const providerConfig = {
          ...(isEdit
            ? toProviderConfigPayload(provider)
            : { models: [], thinkingStyle: "none" }),
          id,
          displayName: String(values.displayName ?? "").trim() || id,
          api: String(values.api ?? "openai-completions"),
          baseUrl: String(values.baseUrl ?? "").trim()
        };
        const res = await post("/api/models/providers", {
          provider: providerConfig,
          apiKey: String(values.apiKey ?? "").trim(),
          clearApiKey: values.clearApiKey === "true"
        });
        showToast(`已保存提供商 ${res.provider?.displayName ?? id}`);
        await hooks.onRefreshModels();
        await openProviderManagerModal(false);
      } catch (err) {
        state.modal.statusMessage = `✗ ${err.message}`;
        renderModal();
      }
    }
  }, pushHistory);
}

export async function openDiscoverModal(provider, pushHistory = true) {
  if (!provider) {
    showToast("没有可探测的提供商");
    return;
  }
  const existingModels = provider.models ?? [];
  const existingIds = new Set(existingModels.map((m) => m.id));
  const selected = new Set();
  const items = [];
  const discoveredById = new Map();
  openModal({
    title: `查找可用模型 · ${provider.displayName}`,
    subtitle: "正在查找可用模型…",
    size: "large",
    searchable: true,
    searchPlaceholder: "输入模型名称或 ID 搜索…",
    items,
    actions: [
      {
        label: "全选当前可见",
        onClick: () => {
          for (const item of getFilteredModalItems()) {
            if (!item.checkbox) continue;
            item.checked = true;
            selected.add(item.id);
          }
          renderModal();
        }
      },
      {
        label: "清空选择",
        onClick: () => {
          for (const item of items) item.checked = false;
          selected.clear();
          renderModal();
        }
      },
      {
        label: "采纳选中模型",
        onClick: async () => {
          const chosen = [];
          for (const id of selected) {
            const model = discoveredById.get(id);
            if (!model) continue;
            chosen.push({
              id,
              ...(model.name && model.name !== id ? { displayName: model.name } : {}),
              ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
              ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {})
            });
          }
          // 探测结果中未出现的既有模型保持原样，避免意外丢失
          for (const model of existingModels) {
            if (!discoveredById.has(model.id)) chosen.push(model);
          }
          if (chosen.length === 0 && existingModels.length > 0) {
            state.modal.statusMessage = "✗ 已有模型列表不能清空为 0 个";
            renderModal();
            return;
          }
          try {
            await post("/api/models/providers", {
              provider: { ...toProviderConfigPayload(provider), models: chosen }
            });
            showToast(`已采纳 ${chosen.length} 个模型`);
            await hooks.onRefreshModels();
            closeModal(false);
          } catch (err) {
            state.modal.statusMessage = `✗ ${err.message}`;
            renderModal();
          }
        }
      }
    ],
    onToggleItem: (item, checked) => {
      if (checked) selected.add(item.id);
      else selected.delete(item.id);
    }
  }, pushHistory);

  try {
    const data = await post("/api/models/discover", { providerId: provider.id });
    if (!state.modal?.title?.startsWith("查找可用模型")) return;
    const models = data.models ?? [];
    items.length = 0;
    for (const model of models) {
      discoveredById.set(model.id, model);
      if (existingIds.has(model.id)) selected.add(model.id);
      const capacity = formatModelCapacity(model.contextWindow, model.maxOutputTokens);
      items.push({
        id: model.id,
        label: model.id,
        description: [model.name && model.name !== model.id ? model.name : "", capacity]
          .filter(Boolean)
          .join(" · "),
        checkbox: true,
        checked: existingIds.has(model.id),
        badge: capacity || undefined
      });
    }
    state.modal.items = items;
    state.modal.emptyText = "未找到可用模型";
    state.modal.statusMessage = models.length === 0 ? "提供商未返回任何可用模型" : "";
    state.modal.dynamicSubtitle = (visible, total) =>
      `显示 ${visible} / 共 ${total} 个可用模型 · 已选 ${selected.size} 个`;
    renderModal();
  } catch (err) {
    if (!state.modal) return;
    state.modal.statusMessage = `✗ ${err.message}`;
    renderModal();
  }
}

export async function openSessionsModal(pushHistory = false) {
  await hooks.onRefreshSessions();
  const orderedSessions = sortSessionsByTime(state.sessions);
  openModal({
    title: "会话管理",
    subtitle: `共 ${orderedSessions.length} 个会话 · 当前：${state.sessionId}`,
    size: "large",
    searchable: true,
    searchPlaceholder: "搜索会话 ID 或摘要…",
    items: orderedSessions.map((s) => {
      const rel = formatRelativeTime(s.updatedAt);
      const isRunning = state.runningSessionIds?.has(s.sessionId);
      const badge = isRunning
        ? "执行中"
        : s.active
          ? "当前"
          : rel || `${s.messageCount} 条`;
      return {
        id: s.sessionId,
        label: (s.preview && s.preview.trim()) ? s.preview.trim() : s.sessionId,
        description: `${s.sessionId} · ${s.messageCount} 条消息${rel ? ` · ${rel}` : ""}`,
        badge,
        session: s
      };
    }),
    actions: [
      {
        label: "+ 新建",
        onClick: async () => {
          try {
            closeModal();
            await hooks.onCreateSession();
          } catch (err) {
            showToast(`新建会话失败: ${err.message}`, "error");
          }
        }
      },
      {
        label: "分叉 (/fork)",
        onClick: async (item) => {
          if (!item) return;
          if (!item.session.active) await post(`/api/sessions/${encodeURIComponent(item.id)}/switch`);
          const res = await post(`/api/sessions/${encodeURIComponent(item.id)}/fork`, {});
          showToast(`已分叉会话 ${res.sessionId}`);
          closeModal();
          await hooks.onRefreshSessions();
          await hooks.onReloadCurrentMessages();
        }
      },
      {
        label: "导出 MD",
        onClick: async (item) => {
          if (!item) return;
          await downloadExport(item.id, "md");
        }
      },
      {
        label: "导出结构化 JSON",
        onClick: async (item) => {
          if (!item) return;
          await downloadExport(item.id, "transcript");
        }
      },
      {
        label: "删除当前选中",
        danger: true,
        onClick: async (item) => {
          if (!item) return;
          try {
            await api(`/api/sessions/${encodeURIComponent(item.id)}`, { method: "DELETE" });
            showToast(`已删除会话 ${item.id}`);
            await openSessionsModal(false);
            await hooks.onReloadCurrentMessages();
          } catch (err) {
            const msg = err?.message || "删除会话失败";
            state.modal.statusMessage = `✗ ${msg}`;
            renderModal();
            showToast(msg, "error");
          }
        }
      }
    ],
    onSelect: async (item) => {
      await hooks.onSwitchSession(item.id);
      closeModal();
    }
  }, pushHistory);
}

export async function downloadExport(sessionId, format) {
  try {
    const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`);
    const blob = new Blob([res.content], {
      type: format === "transcript" ? "application/json;charset=utf-8" : "text/plain;charset=utf-8"
    });
    const extension = format === "transcript" ? "transcript.json" : res.format;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${res.sessionId}.${extension}`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`已导出 ${res.sessionId}.${extension}`);
  } catch (err) {
    showToast(`导出失败: ${err.message}`, "error");
  }
}

export function openDiffModal(initialIdx = 0, pushHistory = false) {
  const ordered = [...(state.fileDiffs ?? [])].reverse();
  if (ordered.length === 0) {
    showToast("本会话暂无文件变更");
    return;
  }
  const target = ordered[Math.max(0, Math.min(ordered.length - 1, initialIdx))];
  openModal({
    title: `文件变更 Diff · ${target.path}`,
    subtitle: `+${target.addedLines} / -${target.removedLines}（共 ${ordered.length} 个变更文件）`,
    size: "large",
    preLines: target.diffLines ?? [],
    actions: ordered.length > 1
      ? ordered.map((f, idx) => ({
          label: `${f.path.split(/[\\/]/).pop()}`,
          onClick: () => openDiffModal(idx, false)
        }))
      : []
  }, pushHistory);
}

export function openTasksModal(pushHistory = false) {
  const steps = state.taskPlan?.steps ?? [];
  openModal({
    title: "任务规划 (Tasks)",
    subtitle: state.taskPlan?.goal || "当前会话任务步骤",
    size: "medium",
    items: steps.map((st, idx) => ({
      id: String(idx),
      label: `${idx + 1}. ${st.title}`,
      description: st.preview,
      badge: st.status
    })),
    emptyText: "暂无任务规划步骤"
  }, pushHistory);
}

export async function openTrajectoryModal(pushHistory = false) {
  const data = await api("/api/trajectory");
  const lines = [];
  for (const turn of data.turns ?? []) {
    lines.push(`── 回合 #${turn.turnIndex} [${turn.status}] ──`);
    lines.push(`输入: ${turn.userInput}`);
    for (const step of turn.steps ?? []) {
      const usage = step.usage
        ? `tokens ${step.usage.totalTokens} (p:${step.usage.promptTokens}/c:${step.usage.completionTokens})`
        : "无用量";
      lines.push(`  step ${step.step}: ${usage}`);
      for (const t of step.tools ?? []) {
        const dec = t.policy ? ` [${t.policy.decision}]` : "";
        lines.push(`    ⚙ ${t.name}${dec} -> ${t.ok === false ? "✗" : "✓"} ${t.outputPreview ?? ""}`);
      }
    }
    lines.push("");
  }
  openModal({
    title: "执行轨迹 (Trajectory)",
    subtitle: `共 ${(data.turns ?? []).length} 个回合`,
    size: "large",
    preLines: lines.length > 0 ? lines : ["暂无执行轨迹"]
  }, pushHistory);
}

export async function openPluginsModal(pushHistory = false) {
  await hooks.onRefreshPlugins();
  const groups = [
    { key: "discovered", label: "本地发现 (.lincode/plugins)" },
    { key: "package", label: "npm 包插件" },
    { key: "configured", label: "显式配置插件" },
    { key: "builtin", label: "内置插件" }
  ];
  const items = [];
  for (const g of groups) {
    const matched = state.plugins.filter((p) => p.source === g.key);
    if (matched.length === 0) continue;
    items.push({ id: `__hdr_${g.key}`, label: `${g.label} (${matched.length})`, isHeader: true });
    for (const p of matched) {
      const catText = p.categoryLabel || p.category;
      const titleText = p.displayName ? `${p.displayName} (${p.id})` : p.id;
      items.push({
        id: p.id,
        label: titleText,
        description: `${catText ? `[${catText}] · ` : ""}v${p.version}${p.permissionTier ? ` · ${p.permissionTier}` : ""}${p.error ? ` · ${p.error}` : ""}`,
        badge: `${p.state}${p.protected ? " · 核心" : ""}`,
        badgeWarn: p.state !== "active",
        plugin: p
      });
    }
  }
  openModal({
    title: "插件管理 (Plugins)",
    subtitle: `已注册 ${state.plugins.length} 个插件`,
    size: "large",
    searchable: true,
    items,
    actions: [
      {
        label: "启用/禁用",
        onClick: async (item) => {
          if (!item?.plugin) return;
          if (item.plugin.protected) {
            showToast("核心插件受保护不可禁用", "error");
            return;
          }
          await post(`/api/plugins/${encodeURIComponent(item.id)}/toggle`, { enabled: !item.plugin.enabled });
          showToast(`已${item.plugin.enabled ? "禁用" : "启用"} ${item.id}`);
          await openPluginsModal(false);
        }
      },
      {
        label: "热重载",
        onClick: async (item) => {
          if (!item?.plugin) return;
          await post(`/api/plugins/${encodeURIComponent(item.id)}/reload`);
          showToast(`已热重载 ${item.id}`);
          await openPluginsModal(false);
        }
      },
      {
        label: "扫描目录",
        onClick: async () => {
          const res = await post("/api/plugins/rescan", {});
          const parts = [`发现 ${(res.discoveredIds ?? []).length} 个`];
          if ((res.removedIds ?? []).length > 0) parts.push(`移除 ${res.removedIds.length} 个`);
          if ((res.errors ?? []).length > 0) parts.push(`失败 ${res.errors.length} 个`);
          showToast(`扫描完成: ${parts.join("，")}`);
          await openPluginsModal(false);
        }
      }
    ]
  }, pushHistory);
}

export async function openToolsModal(pushHistory = false) {
  const data = await api("/api/tools");
  const tools = data.tools ?? [];
  openModal({
    title: "已装配工具 (Tools)",
    subtitle: `共 ${tools.length} 个工具`,
    size: "large",
    searchable: true,
    items: tools.map((t) => ({
      id: t.name,
      label: t.name,
      description: t.description,
      badge: t.interactive ? "交互" : undefined
    }))
  }, pushHistory);
}

function showAgentDetail(r, push) {
  openModal({
    kind: "agent-detail", runId: r.runId,
    title: `子代理详情 · ${r.role || r.runId}`,
    subtitle: `${r.runId} · ${r.status} · ${r.backend}`,
    size: "large",
    preLines: [
      `Run ID: ${r.runId}`,
      `状态: ${r.status} (depth=${r.depth ?? 1}, mode=${r.mode ?? "isolated"})`,
      `统计: steps=${r.steps}, tools=${r.toolCallsExecuted}`,
      formatAgentUsage(r),
      ...(r.lastProgress ? [`最新进度: ${r.lastProgress}`] : []),
      `任务: ${r.task}`,
      ...(r.timeline?.length ? ["", "工作记录", ...r.timeline] : []),
      "",
      ...(r.reply || r.error || "(暂无输出)").split(/\r?\n/)
    ]
  }, push);
}

export async function refreshSubagentsQuiet() {
  try {
    const data = await api("/api/subagents");
    if (data.sessionId !== state.sessionId) return;
    state.subagents = data.runs ?? [];
    state.subagentBudget = data.budget ?? null;
    hooks.onRenderSidebar();
    if (state.modal?.kind === "agents") {
      await openAgentsModal(false);
    } else if (state.modal?.kind === 'agent-detail') {
      const r = state.subagents.find(row => row.runId === state.modal.runId);
      if (r) showAgentDetail(r, false);
    }
  } catch {
    /* 忽略刷新瞬断 */
  }
}

export async function openAgentsModal(pushHistory = false) {
  const data = await api("/api/subagents");
  if (data.sessionId !== state.sessionId) return;
  const runs = data.runs ?? [];
  const backends = (data.backends ?? []).map((b) => (typeof b === "string" ? b : b.id));
  const b = data.budget;
  if (b) state.subagentBudget = b;
  const budgetSummary = b
    ? ` · 活跃 ${b.activeRuns} · 共享步数 ${b.usedSteps}/${b.maxTotalSteps} · 工具 ${b.usedToolCalls}/${b.maxTotalToolCalls}`
    : "";
  openModal({
    kind: "agents",
    title: "子代理实时观测 (Subagents)",
    subtitle: `后端: ${backends.join(", ") || "builtin"} · 记录 ${runs.length} 条${budgetSummary}`,
    size: "large",
    items: runs.map((r) => ({
      id: r.runId,
      label: `${r.role || r.runId.slice(0, 8)} (d=${r.depth ?? 1})`,
      description: `${r.backend} · steps=${r.steps} · tools=${r.toolCallsExecuted}${r.lastProgress ? ` · ${r.lastProgress}` : ""} · ${r.task.slice(0, 48)}`,
      badge: r.needsRevision ? "待修改" : r.status,
      badgeWarn: r.status === "failed" || r.status === "cancelled" || r.status === "budget_exhausted",
      run: r
    })),
    emptyText: "暂无子代理运行记录",
    onSelect: (item) => {
      if (!item?.run) return;
      showAgentDetail(item.run, true);
    },
    actions: [
      {
        label: "取消选中任务",
        danger: true,
        onClick: async (item) => {
          if (!item?.run) return;
          await post(`/api/subagents/${encodeURIComponent(item.id)}/cancel`);
          await openAgentsModal(false);
        }
      },
      {
        label: "全部取消",
        danger: true,
        onClick: async () => {
          await post("/api/subagents/cancel-all");
          await openAgentsModal(false);
        }
      }
    ]
  }, pushHistory);
}

export async function openMcpModal(pushHistory = false) {
  try {
    const [res, srvRes] = await Promise.all([
      post("/api/commands/execute", { line: "/mcp" }),
      post("/api/commands/execute", { line: "/mcp servers" }).catch(() => ({ lines: [] }))
    ]);
    const srvLines = (srvRes.lines ?? []).map((l) => l.text);
    const lines = (res.lines ?? []).map((l) => l.text);
    const merged = [
      ...(srvLines.length > 0 ? ["[服务连接与重连状态]", ...srvLines, ""] : []),
      ...lines
    ];
    openModal({
      title: "MCP 服务与资源 (/mcp)",
      subtitle: "已连接 MCP 服务器（Stdio/HTTP）、工具、Resources 与 Prompts",
      size: "large",
      preLines: merged.length > 0 ? merged : ["未配置或未发现 MCP 服务输出"]
    }, pushHistory);
  } catch (err) {
    showToast(`查询 MCP 失败: ${err.message}`, "error");
  }
}

export async function openHooksModal(pushHistory = false) {
  try {
    const data = await api("/api/hooks");
    const hooksList = data.hooks ?? [];
    openModal({
      title: "声明式生命周期钩子 (/hooks)",
      subtitle: `共 ${hooksList.length} 条规则`,
      size: "large",
      searchable: true,
      items: hooksList.map((h) => ({
        id: h.id,
        label: `[${h.phase}] ${h.id}`,
        description: `matcher=${h.matcher || "*"} · blocking=${h.blocking} · failClosed=${h.failClosed} · cmd=${h.command}`,
        badge: `${h.timeoutMs}ms`
      })),
      emptyText: "当前未配置声明式钩子规则"
    }, pushHistory);
  } catch (err) {
    showToast(`查询钩子失败: ${err.message}`, "error");
  }
}

export async function openCommandLinesModal(line, title, subtitle, pushHistory = false) {
  try {
    const res = await post("/api/commands/execute", { line });
    const lines = (res.lines ?? []).map((l) => l.text);
    openModal({
      title,
      subtitle,
      size: "medium",
      preLines: lines.length > 0 ? lines : [`命令 ${line} 暂无输出`]
    }, pushHistory);
  } catch (err) {
    showToast(`执行 ${line} 失败: ${err.message}`, "error");
  }
}

export function openCostModal(pushHistory = false) {
  return openCommandLinesModal("/cost", "会话 Token 与开销统计 (/cost)", `当前会话 ${state.sessionId || "default"}`, pushHistory);
}

export function openDoctorModal(pushHistory = false) {
  return openCommandLinesModal("/doctor", "LinCode 运行诊断 (/doctor)", `工作目录: ${state.cwd}`, pushHistory);
}

function resolveUpdaterApiBase() {
  const sections = Array.isArray(state.settingsSections) ? state.settingsSections : [];
  const match = sections.find(
    (s) => s && typeof s.statusApiPath === "string" && /\/api\/plugins\/[^/]+-updater\/status$/.test(s.statusApiPath)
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
      if (state.modal?.kind === "update") {
        renderModal();
      }
      if (status !== "running" && !state.updaterStatus?.job?.restarting) {
        stopUpdaterPolling();
      }
    });
  }, 600);
}

const SKIPPED_UPDATE_VERSION_KEY = "lincode-skipped-update-version";
let autoPromptedVersion = "";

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
    if (state.modal?.kind === "update") renderModal();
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
    if (state.modal?.kind === "update") {
      syncUpdateModalActions();
      renderModal();
    }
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
    if (state.modal?.kind === "update") {
      syncUpdateModalActions();
      renderModal();
    }
  }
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
    syncUpdateModalActions();
    renderModal();
  }
  try {
    const res = await post(url, {});
    if (res?.state) applyUpdaterState(res.state);
    startUpdaterPolling();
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
  syncUpdateModalActions();
  renderModal();
}

function renderUpdateModalBody(body) {
  const data = state.updaterStatus;
  const wrap = el("div", "update-modal-view");
  if (!data) {
    wrap.append(el("div", "dialog-empty", "正在读取版本与更新状态…"));
    body.append(wrap);
    return;
  }

  if (state.modal?.checking) {
    const checking = el("div", "update-progress-strip");
    const head = el("div", "update-progress-head");
    head.append(el("span", "truncate", "正在检查最新版本…"));
    checking.append(head);
    wrap.append(checking);
  }

  const job = data.job && typeof data.job === "object" ? data.job : null;
  const fw = data.framework && typeof data.framework === "object" ? data.framework : null;
  const prod = data.product && typeof data.product === "object" ? data.product : null;
  const avail = data.available && typeof data.available === "object" ? data.available : null;
  const hasJobActivity = Boolean(
    job && (job.status === "running" || job.status === "done" || job.status === "error" || job.restarting)
  );
  const hasProdUpdate = Boolean(prod?.hasUpdate);
  const hasFwUpdate = Boolean(fw?.hasUpdate);
  const hasUpdate = Boolean(hasProdUpdate || hasFwUpdate || avail?.hasUpdate);

  // 1. 顶部结论区（先结论后细节）
  if (hasUpdate) {
    const hero = el("div", "update-hero");
    const targetLabel = hasProdUpdate && prod?.latestVersion
      ? `v${prod.latestVersion}`
      : hasFwUpdate && fw?.latestVersion
        ? `${fw.name || "LinCode"} 框架 v${fw.latestVersion}`
        : avail?.latestVersion
          ? `v${avail.latestVersion}`
          : "新版本";
    const curVer = hasProdUpdate
      ? (prod?.currentVersion || data.currentVersion || state.version || "unknown")
      : (fw?.currentVersion || data.currentVersion || state.version || "unknown");
    hero.append(
      el("div", "update-hero-version", targetLabel),
      el("div", "update-hero-desc", `当前版本 v${curVer}，新版本已可用。`)
    );
    if (fw && (hasProdUpdate || hasFwUpdate)) {
      const fwVer = fw.hasUpdate && fw.latestVersion
        ? `v${fw.currentVersion} → v${fw.latestVersion}`
        : `v${fw.currentVersion || "unknown"}`;
      const fwInline = el("div", "update-fw-inline");
      fwInline.append(
        el("span", "update-version-label", `${fw.name || "LinCode"} 框架`),
        el("span", "update-version-value", fwVer),
        el("span", `update-pill ${fw.hasUpdate ? "available" : "ok"}`, fw.hasUpdate ? "有新版本" : "最新")
      );
      hero.append(fwInline);
    }
    wrap.append(hero);
  } else {
    const card = el("div", "update-version-card");
    if (prod) {
      const row = el("div", "update-version-row");
      row.append(el("span", "update-version-label", state.brand?.productName || "LinCode"));
      const right = el("div", "update-version-row");
      right.append(
        el("span", "update-version-value", `v${prod.currentVersion || state.version || "unknown"}`),
        el("span", "update-pill ok", "已是最新")
      );
      row.append(right);
      card.append(row);
    }
    if (fw) {
      const row = el("div", "update-version-row");
      row.append(el("span", "update-version-label", `${fw.name || "LinCode"} 框架`));
      const right = el("div", "update-version-row");
      right.append(
        el("span", "update-version-value", `v${fw.currentVersion || "unknown"}`),
        el("span", "update-pill ok", "最新")
      );
      row.append(right);
      card.append(row);
    }
    wrap.append(card);
  }

  if (!hasUpdate && !hasJobActivity) {
    body.append(wrap);
    return;
  }

  // 2. 更新进度条与步骤明细（仅在更新中 / 重启中 / 完成 / 失败时显示）
  if (hasJobActivity) {
    const progressView = resolveUpdateProgressView(job);
    const stripCls = `update-progress-strip${job?.restarting ? " is-restarting" : ""}${job?.status === "error" ? " is-error" : ""}`;
    const strip = el("div", stripCls);
    const stripHead = el("div", "update-progress-head");
    const stripMeta = el("div", "update-progress-meta");
    if (progressView.stepCounter) {
      stripMeta.append(el("span", "update-step-counter", progressView.stepCounter));
    }
    stripMeta.append(el("span", "update-version-value", `${progressView.percent}%`));
    stripHead.append(el("span", "truncate", progressView.headline), stripMeta);
    const track = el("div", "update-progress-track");
    const fill = el("div", "update-progress-fill");
    fill.style.width = `${progressView.percent}%`;
    track.append(fill);
    strip.append(stripHead, track);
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
    wrap.append(strip);
  }

  // 3. 新版本更新内容（只展示 Release 说明，滚动显示）
  const notesText = job?.releaseNotes || (prod?.hasUpdate ? prod.releaseNotes : "") || (fw?.hasUpdate ? fw.releaseNotes : "") || "";
  const releaseUrl = job?.releaseUrl || (prod?.hasUpdate ? prod.releaseUrl : "") || (fw?.hasUpdate ? fw.releaseUrl : "") || "";
  const targetVer = (prod?.hasUpdate ? prod.latestVersion : fw?.hasUpdate ? fw.latestVersion : "") || avail?.latestVersion || "";
  const publishedAt = (prod?.hasUpdate ? prod.publishedAt : fw?.hasUpdate ? fw.publishedAt : "") || avail?.publishedAt || "";

  if (hasUpdate || notesText) {
    const detailPanel = el("div", "update-detail-panel");
    const head = el("div", "update-notes-head");
    head.append(el("span", "", "更新内容"));
    if (releaseUrl && /^https:\/\/github\.com\//.test(releaseUrl)) {
      const link = document.createElement("a");
      link.className = "update-notes-link";
      link.href = releaseUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "GitHub 发布页 ↗";
      head.append(link);
    }
    detailPanel.append(head);

    const scrollBox = el("div", "update-scroll-box");
    if (notesText) {
      let displayNotes = String(notesText).trim();
      const hasHeader = /^\[[^\]]+\]/.test(displayNotes);
      if (!hasHeader && targetVer) {
        const datePart = typeof publishedAt === "string" && publishedAt.length >= 10 ? ` - ${publishedAt.slice(0, 10)}` : "";
        displayNotes = `[${targetVer}]${datePart}\n\n${displayNotes}`;
      }
      renderSafeMarkdown(scrollBox, displayNotes, { repo: data.repo });
    } else {
      scrollBox.append(el("div", "update-scroll-empty", "暂无新版本发布说明。"));
    }
    detailPanel.append(scrollBox);
    wrap.append(detailPanel);
  }

  body.append(wrap);
}

function syncUpdateModalActions() {
  if (!state.modal || state.modal.kind !== "update") return;
  const urls = resolveUpdaterApiBase();
  if (!urls) return;
  const data = state.updaterStatus;
  const job = data?.job;
  const running = job?.status === "running" || job?.restarting === true;
  const fw = data?.framework;
  const prod = data?.product;
  const hasProdUpdate = Boolean(prod?.hasUpdate);
  const hasFwUpdate = Boolean(fw?.hasUpdate);
  const hasUpdate = hasProdUpdate || hasFwUpdate || Boolean(data?.available?.hasUpdate);
  const targetVer = resolvePrimaryUpdateVersion(data);

  if (hasUpdate) {
    state.modal.title = "发现新版本";
    state.modal.headerIcon = "sparkle";
    state.modal.subtitle = "";
  } else {
    state.modal.title = "版本更新";
    state.modal.headerIcon = undefined;
    state.modal.subtitle = "";
  }

  const actions = [];
  if (hasUpdate) {
    actions.push({
      label: "取消",
      disabled: false,
      onClick: () => closeModal(false)
    });
    if (targetVer && !running) {
      actions.push({
        label: "跳过此版本",
        disabled: false,
        onClick: () => {
          setSkippedUpdateVersion(targetVer);
          closeModal(false);
          showToast(`已跳过 v${targetVer} 的自动提醒`, "ok");
        }
      });
    }
    if (hasFwUpdate && fw?.canInstall !== false) {
      actions.push({
        label: hasProdUpdate ? "更新框架" : `更新框架 v${fw.latestVersion}`,
        icon: hasProdUpdate ? undefined : "download",
        primary: !hasProdUpdate,
        disabled: running,
        onClick: async () => {
          await startUpdateAction(urls.relyUrl, "正在启动框架更新…");
        }
      });
    }
    if (hasProdUpdate) {
      if (prod?.canInstall) {
        actions.push({
          label: "立即更新",
          icon: "download",
          primary: true,
          disabled: running,
          onClick: async () => {
            await startUpdateAction(urls.fullUrl, "正在启动更新任务…");
          }
        });
      } else if (prod?.releaseUrl && /^https:\/\/github\.com\//.test(prod.releaseUrl)) {
        actions.push({
          label: "前往发布页 ↗",
          primary: true,
          disabled: false,
          onClick: () => {
            window.open(prod.releaseUrl, "_blank", "noopener,noreferrer");
          }
        });
      }
    }
  } else {
    actions.push({
      label: "重新检查",
      disabled: running,
      onClick: async () => {
        try {
          const res = await post(urls.checkUrl, { forceCheck: true });
          if (res?.state) applyUpdaterState(res.state);
          else await refreshUpdaterStatusQuiet();
          syncUpdateModalActions();
          renderModal();
        } catch (err) {
          showToast(`检查更新失败: ${err.message}`, "error");
        }
      }
    });
    actions.push({
      label: "关闭",
      disabled: false,
      onClick: () => closeModal(false)
    });
  }

  state.modal.actions = actions;
}

export async function openUpdateModal(subcommand = "check", pushHistory = false) {
  const urls = resolveUpdaterApiBase();
  if (!urls) {
    const line = subcommand ? `/update ${subcommand}` : "/update";
    return openCommandLinesModal(line, `检查与框架更新 (${line})`, `当前版本: v${state.version || "unknown"}`, pushHistory);
  }

  if (state.modal?.kind !== "update") {
    openModal({
      kind: "update",
      title: "版本更新",
      subtitle: "",
      size: "medium",
      customRender: renderUpdateModalBody,
      actions: [],
      onClose: () => {
        stopUpdaterPolling();
      }
    }, pushHistory);
  } else {
    renderModal();
  }

  const normalized = String(subcommand || "check").trim().toLowerCase();
  if (!state.updaterStatus || (normalized !== "prompt" && normalized !== "status")) {
    await refreshUpdaterStatusQuiet();
  }
  if (state.updaterStatus?.job?.status === "running" || state.updaterStatus?.job?.restarting) {
    startUpdaterPolling();
  }
  syncUpdateModalActions();
  renderModal();

  if (normalized === "prompt" || normalized === "status") {
    return;
  }

  if (normalized === "rely") {
    await startUpdateAction(urls.relyUrl, "正在启动框架更新…");
    return;
  }
  if (normalized === "apply") {
    await startUpdateAction(urls.fullUrl, "正在启动更新任务…");
    return;
  }
  if (normalized === "check") {
    if (state.modal?.kind === "update") {
      state.modal.checking = true;
      syncUpdateModalActions();
      renderModal();
    }
    try {
      const res = await post(urls.checkUrl, { forceCheck: true });
      if (res?.state) applyUpdaterState(res.state);
    } catch (err) {
      showToast(`检查更新失败: ${err.message}`, "error");
    } finally {
      if (state.modal?.kind === "update") {
        state.modal.checking = false;
      }
    }
  }
  syncUpdateModalActions();
  renderModal();
}

export function openCommandsModal(pushHistory = false) {
  return openCommandLinesModal("/commands", "自定义工作区斜杠命令 (/commands)", ".lincode/commands/*.md", pushHistory);
}

export function openInitModal(pushHistory = false) {
  return openCommandLinesModal("/init", "初始化工作区规范 (/init)", `工作目录: ${state.cwd}`, pushHistory);
}

export function openKeysModal(pushHistory = false) {
  openModal({
    title: "快捷键",
    subtitle: "",
    size: "medium",
    items: [
      { id: "k1", label: "Tab", description: "输入框为空时切换 Plan / Build 模式" },
      { id: "k2", label: "Shift+Tab / Ctrl+P", description: "打开或轮换权限档位浮层" },
      { id: "k3", label: "Ctrl+B", description: "折叠 / 展开右侧任务与 Diff 边栏" },
      { id: "k4", label: "Ctrl+O", description: "折叠 / 展开全部长工具输出" },
      { id: "k5", label: "Ctrl+E", description: "折叠 / 展开全部工具执行流程组" },
      { id: "k6", label: "Ctrl+G", description: "打开文件变更完整 Diff 弹窗" },
      { id: "k7", label: "Alt+S", description: "打开 / 关闭左侧会话列表抽屉" },
      { id: "k8", label: "F1 / Alt+K", description: "打开快捷键面板" },
      { id: "k9", label: "Esc", description: "关闭弹窗/浮层，或中断生成中的回合" }
    ]
  }, pushHistory);
}

export function openHelpModal() {
  openModal({
    title: `${state.brand?.productName || "LinCode"} v${state.version}`,
    subtitle: "",
    size: "medium",
    items: [
      { id: "models", label: "模型与 API Key (/models)", description: "切换厂商预设、配置 Key 与思考强度", badge: formatModelDisplayName(state.currentModel?.name ?? "") },
      { id: "sessions", label: "多会话管理 (/sessions)", description: "搜索、切换、分叉、导出或删除会话", badge: `${state.sessions.length} 个` },
      { id: "tools", label: "已装配工具 (/tools)", description: "查看全部可用工具清单", badge: `${state.toolNames.length} 个` },
      { id: "plugins", label: "插件管理 (/plugins)", description: "启停或热重载插件", badge: `${state.plugins.length} 个` },
      { id: "mcp", label: "MCP 能力 (/mcp)", description: "查看 MCP 服务、重连状态、Resources 与 Prompts" },
      { id: "hooks", label: "生命周期钩子 (/hooks)", description: "查看 PreToolUse / PostToolUse / TurnEnd 规则" },
      { id: "commands", label: "自定义命令 (/commands)", description: "查看并重载 .lincode/commands/*.md 模板" },
      { id: "cost", label: "Token 开销统计 (/cost)", description: "查看当前会话各回合与累计 Token 消耗" },
      { id: "doctor", label: "运行诊断自检 (/doctor)", description: "检查 Node 环境、API Key 与工作区安全配置" },
      { id: "update", label: "版本更新 (/update)", description: "检查并安装新版本" },
      { id: "init", label: "初始化工作区规范 (/init)", description: "预览或生成项目根目录 LINCODE.md 协作模板" },
      { id: "keys", label: "快捷键面板 (/keys)", description: "查看全部键盘快捷键" }
    ],
    onSelect: (item) => {
      if (item.id === "models") void openModelsModal(true);
      else if (item.id === "sessions") void openSessionsModal(true);
      else if (item.id === "tools") void openToolsModal(true);
      else if (item.id === "plugins") void openPluginsModal(true);
      else if (item.id === "mcp") void openMcpModal(true);
      else if (item.id === "hooks") void openHooksModal(true);
      else if (item.id === "commands") void openCommandsModal(true);
      else if (item.id === "cost") void openCostModal(true);
      else if (item.id === "doctor") void openDoctorModal(true);
      else if (item.id === "update") void openUpdateModal("status", true);
      else if (item.id === "init") void openInitModal(true);
      else if (item.id === "keys") openKeysModal(true);
    }
  });
}

export async function openClarifierModal(pushHistory = false) {
  try {
    const sidQuery = state.sessionId ? `?sessionId=${encodeURIComponent(state.sessionId)}` : "";
    const data = await api(`/api/plugins/task-clarifier/state${sidQuery}`);
    const briefText = data.brief
      ? `v${data.brief.version} · ${data.brief.goal}`
      : "无";
    openModal({
      kind: "clarifier",
      title: "提问引导 (/clarify)",
      subtitle: `模式: ${data.mode} · 本会话跳过: ${data.skipClarify ? "是" : "否"} · 简报: ${briefText}`,
      size: "medium",
      items: [
        { id: "mode:smart", label: "智能模式 (smart)", description: "仅在高价值关键条件缺失时触发一次澄清", badge: data.mode === "smart" ? "当前" : "" },
        { id: "mode:manual", label: "手动模式 (manual)", description: "仅在主动输入 /clarify 时触发", badge: data.mode === "manual" ? "当前" : "" },
        { id: "mode:off", label: "关闭 (off)", description: "不拦截任何请求", badge: data.mode === "off" ? "当前" : "" },
        { id: "once", label: "预约下一次澄清", description: "下一条发送的需求将强制进入一次澄清分析" },
        { id: "toggle-skip", label: data.skipClarify ? "恢复本会话引导" : "本会话跳过引导" },
        ...(data.brief ? [{ id: "clear", label: `清除任务简报 (v${data.brief.version})`, description: data.brief.goal }] : [])
      ],
      onSelect: async (item) => {
        const body = { sessionId: state.sessionId };
        if (item.id.startsWith("mode:")) body.mode = item.id.slice(5);
        else if (item.id === "once") { body.onceArmed = true; body.skipClarify = false; }
        else if (item.id === "toggle-skip") body.skipClarify = !data.skipClarify;
        else if (item.id === "clear") body.clearBrief = true;
        await post("/api/plugins/task-clarifier/config", body);
        await openClarifierModal(false);
      }
    }, pushHistory);
  } catch (err) {
    showToast(`读取提问引导状态失败: ${err.message}`, "error");
  }
}

export async function openTeamModal(pushHistory = false) {
  try {
    const sidQuery = state.sessionId ? `?sessionId=${encodeURIComponent(state.sessionId)}` : "";
    const data = await api(`/api/plugins/agent-teams/state${sidQuery}`);
    const teams = data.teams ?? [];
    const b = data.budget;
    const budgetText = b ? ` · 共享步数 ${b.usedSteps}/${b.maxTotalSteps} · 工具 ${b.usedToolCalls}/${b.maxTotalToolCalls}` : "";
    if (teams.length === 0) {
      openModal({
        kind: "team",
        title: "团队编排 (/team)",
        subtitle: `当前会话暂无活跃团队${budgetText}`,
        size: "medium",
        preLines: ["默认不自动启动团队。可使用 /team start <任务目标> 发起团队协作。"]
      }, pushHistory);
      return;
    }
    const team = teams[teams.length - 1];
    openModal({
      kind: "team",
      title: `团队编排: ${team.name} (/team)`,
      subtitle: `状态: ${team.status} · 成员 ${team.members.length} · 任务 ${team.tasks.length}${budgetText}`,
      size: "large",
      items: team.tasks.map((t) => ({
        id: t.id,
        label: `[L${t.depth ?? 0}] ${t.id} ${t.subject}`,
        description: `${t.assignee || "未分配"} · attempt=${t.attempt}${t.dependencies?.length ? ` · deps=${t.dependencies.join(",")}` : ""}${t.writeScope?.length ? ` · write=${t.writeScope.join(",")}` : " · 只读"}`,
        badge: t.status,
        badgeWarn: t.status === "failed" || t.status === "cancelled" || t.status === "needs_verification",
        task: t
      })),
      emptyText: "暂无任务",
      onSelect: (item) => {
        if (!item?.task) return;
        const t = item.task;
        openModal({
          kind: "team-task",
          title: `任务详情: ${t.id} ${t.subject}`,
          subtitle: `${t.status} · attempt=${t.attempt}/${t.maxRetries + 1}`,
          size: "medium",
          preLines: [
            `负责人: ${t.assignee || "未分配"}`,
            `依赖: ${t.dependencies?.join(", ") || "无"}`,
            `写入范围: ${t.writeScope?.join(", ") || "只读"}`,
            ...(t.description ? ["", "说明:", t.description] : []),
            ...(t.output ? ["", "输出:", t.output] : []),
            ...(t.evidence ? ["", "验收证据:", t.evidence] : []),
            ...(t.error ? ["", "错误:", t.error] : [])
          ]
        }, true);
      },
      actions: [
        {
          label: team.status === "paused" ? "恢复团队" : "暂停团队",
          onClick: async () => {
            await post("/api/plugins/agent-teams/control", {
              sessionId: state.sessionId,
              teamId: team.id,
              action: team.status === "paused" ? "resume" : "pause"
            });
            await openTeamModal(false);
          }
        },
        {
          label: "取消团队",
          danger: true,
          onClick: async () => {
            await post("/api/plugins/agent-teams/control", {
              sessionId: state.sessionId,
              teamId: team.id,
              action: "cancel"
            });
            await openTeamModal(false);
          }
        }
      ]
    }, pushHistory);
  } catch (err) {
    showToast(`读取团队编排状态失败: ${err.message}`, "error");
  }
}
