/**
 * LinCode - 统一模型管理器 TUI 弹窗（模型分组选择、API Key、查找可用模型、添加提供商）
 */

import type {
  DiscoveredModelInfo,
  ModelCatalogEntry,
  ModelProviderConfig,
  ProviderModelConfig,
  ThinkingLevel
} from "../../contracts/model.ts";
import type {
  DialogOption,
  DialogService,
  ModalSpec,
  ModelSwitcherService,
  SlashCommandIo
} from "../../contracts/services.ts";

export function formatThinkingOptionLabel(level: ThinkingLevel | undefined): string {
  switch (level) {
    case "enabled":
      return "开启";
    case "disabled":
      return "关闭";
    case "low":
      return "低";
    case "medium":
      return "中";
    case "high":
      return "高";
    case "max":
      return "最高";
    default:
      return "默认";
  }
}

function formatTokenCapacity(value: number | undefined): string {
  if (value === undefined) return "";
  if (value >= 1_000_000) return `${Math.round(value / 1_000_000)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function formatCapacity(contextWindow?: number, maxOutputTokens?: number): string {
  const parts = [formatTokenCapacity(contextWindow), formatTokenCapacity(maxOutputTokens)].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "";
}

function formatCompactModelLabel(model: string): string {
  if (model === "deepseek-flash") {
    return "DeepSeek-V4.1-Flash";
  }
  if (model === "deepseek-v4-pro") {
    return "DeepSeek-V4-Pro";
  }
  return model
    .replace(/-\d{8}$/, "")
    .replace(/-latest$/, "")
    .replace(/^claude-3-7-/, "claude-3.7-")
    .replace(/^claude-3-5-/, "claude-3.5-");
}

export function buildModelsItems(entries: readonly ModelCatalogEntry[]): DialogOption[] {
  const items: DialogOption[] = [];
  let lastProvider = "";
  for (const entry of entries) {
    if (entry.providerLabel !== lastProvider) {
      if (items.length > 0) {
        items.push({ id: `__spacer_${entry.providerLabel}`, label: "", isHeader: true });
      }
      items.push({
        id: `__header_${entry.providerLabel}`,
        label: entry.providerLabel,
        isHeader: true
      });
      lastProvider = entry.providerLabel;
    }
    const hasThinking = (entry.thinkingLevels?.length ?? 0) > 0;
    const badge = entry.active
      ? hasThinking
        ? "✓ 当前 ›"
        : "✓ 当前"
      : entry.configured
        ? hasThinking
          ? "就绪 ›"
          : "就绪"
        : "需 Key";
    const capacity = formatCapacity(entry.contextWindow, entry.maxOutputTokens);
    items.push({
      id: entry.id,
      label: formatCompactModelLabel(entry.model),
      description: [entry.description, capacity].filter(Boolean).join(" · "),
      badge
    });
  }
  return items;
}

export function buildThinkingModalSpec(
  switcher: ModelSwitcherService,
  entry: ModelCatalogEntry,
  dialog?: DialogService,
  io?: SlashCommandIo,
  isSubmenu = false
): ModalSpec {
  const supported = entry.thinkingLevels ?? [];
  const currentModel = switcher.getCurrentModel();
  const activeLevel = entry.active ? currentModel.thinkingLevel : entry.thinking;
  const choices: Array<ThinkingLevel | undefined> = [undefined, ...supported];
  const items: DialogOption[] = choices.map((level) => {
    const isCurrent = level === activeLevel;
    return {
      id: level ?? "__default__",
      label: formatThinkingOptionLabel(level),
      description: level === undefined ? "使用模型默认配置" : undefined,
      badge: isCurrent ? "✓ 当前" : undefined
    };
  });

  return {
    title: "思考强度 (Thinking effort)",
    subtitle: `${entry.providerLabel} · ${entry.model}`,
    size: "compact",
    searchable: false,
    items,
    footerHint: isSubmenu ? "↑/↓ 选择 · Enter 确认 · Esc 返回" : "↑/↓ 选择 · Enter 确认 · Esc 关闭",
    onSelect: (selected) => {
      const targetLevel = selected.id === "__default__" ? null : (selected.id as ThinkingLevel);
      try {
        const switched = switcher.switchModel(entry.id, targetLevel);
        dialog?.closeModal();
        io?.info(
          `已切换模型为 '${switched.provider.name}'（思考强度: ${formatThinkingOptionLabel(switched.provider.thinkingLevel)}）。`
        );
      } catch (err: unknown) {
        dialog?.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

export function buildApiKeyModalSpec(
  switcher: ModelSwitcherService,
  entry: ModelCatalogEntry,
  dialog: DialogService,
  io?: SlashCommandIo,
  continueSwitchAfterSave = false
): ModalSpec {
  const envName = entry.envNames[0] ?? "API_KEY";
  const masked = switcher.getMaskedApiKey?.(envName);
  return {
    title: `设置 ${entry.providerLabel} API Key`,
    subtitle: `${envName} · ${masked ? `当前: ${masked}` : "当前: 未配置"}`,
    size: "compact",
    inputPlaceholder: `输入或粘贴 ${envName}...`,
    maskInput: true,
    footerHint: "Enter 保存 · Esc 返回",
    onSubmitInput: (rawValue) => {
      const clean = rawValue.trim();
      if (clean === "") {
        dialog.updateModal({ statusMessage: "✗ API Key 不能为空" });
        return;
      }
      try {
        const res = switcher.setApiKey?.(envName, clean);
        if (continueSwitchAfterSave) {
          const refreshed = switcher.listEntries().find((e) => e.id === entry.id) ?? entry;
          if ((refreshed.thinkingLevels?.length ?? 0) > 0 && dialog.pushModal) {
            dialog.popModal?.();
            dialog.pushModal(buildThinkingModalSpec(switcher, refreshed, dialog, io, true));
            return;
          }
          switcher.switchModel(entry.id);
          dialog.closeModal();
          io?.info(`已配置 API Key 并切换模型为 '${switcher.getCurrentModel().name}'。`);
          return;
        }

        const updatedEntries = switcher.listEntries();
        dialog.popModal?.();
        if (dialog.isModalOpen()) {
          dialog.updateModal({
            items: buildModelsItems(updatedEntries),
            statusMessage: res?.reloadedActive
              ? `✓ 已更新 ${envName} 并重载当前模型`
              : `✓ 已保存 ${envName}`
          });
        } else {
          dialog.openModal(buildModelsModalSpec(switcher, dialog, io));
        }
      } catch (err: unknown) {
        dialog.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

async function openDiscoveryFlow(
  switcher: ModelSwitcherService,
  dialog: DialogService,
  io: SlashCommandIo | undefined,
  providerId: string
): Promise<void> {
  let models: readonly DiscoveredModelInfo[];
  try {
    models = await switcher.discoverModels({ providerId });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    io?.error(message);
    dialog.updateModal({ statusMessage: `✗ ${message}` });
    return;
  }
  if (models.length === 0) {
    dialog.updateModal({ statusMessage: "未找到任何可用模型" });
    return;
  }

  const provider = switcher.getProvider(providerId);
  const existingIds = new Set(provider?.models.map((item) => item.id) ?? []);
  const selectedIds = new Set<string>(
    existingIds.size > 0 ? models.filter((m) => existingIds.has(m.id)).map((m) => m.id) : []
  );
  const byId = new Map(models.map((model) => [`${providerId}/${model.id}`, model]));

  const buildItems = (): DialogOption[] =>
    models.map((model) => {
      const checked = selectedIds.has(model.id);
      const cap = formatCapacity(model.contextWindow, model.maxOutputTokens);
      return {
        id: `${providerId}/${model.id}`,
        label: `${checked ? "[✓]" : "[ ]"} ${model.id}`,
        description: [model.name !== model.id ? model.name : "", cap].filter(Boolean).join(" · "),
        badge: checked ? "已常驻" : cap || undefined
      };
    });

  const buildSubtitle = (): string =>
    `已选 ${selectedIds.size} / 共 ${models.length} 个可用模型 · Enter 勾选 · Ctrl+S 保存常驻列表`;

  const toProviderModel = (model: DiscoveredModelInfo): ProviderModelConfig => ({
    id: model.id,
    ...(model.name !== model.id ? { displayName: model.name } : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {})
  });

  const open = dialog.pushModal ?? dialog.openModal;
  open({
    title: `查找并勾选常驻模型 · ${provider?.displayName ?? providerId}`,
    subtitle: buildSubtitle(),
    size: "large",
    searchable: true,
    items: buildItems(),
    actions: [
      { key: "save", label: "ctrl+s 保存到列表" },
      { key: "select_all", label: "ctrl+a 全选/取消" },
      { key: "discover", label: "ctrl+f 立即切换此项" }
    ],
    footerHint: "Enter 勾选/取消 · Ctrl+S 保存常驻 · Ctrl+A 全选 · Ctrl+F 立即切换 · Esc 返回",
    onSelect: (selected) => {
      const model = byId.get(selected.id);
      if (!model) return;
      if (selectedIds.has(model.id)) {
        selectedIds.delete(model.id);
      } else {
        selectedIds.add(model.id);
      }
      dialog.updateModal({
        subtitle: buildSubtitle(),
        items: buildItems(),
        statusMessage: undefined
      });
    },
    onAction: (actionKey, selected) => {
      if (actionKey === "select_all") {
        if (selectedIds.size === models.length) {
          selectedIds.clear();
        } else {
          for (const model of models) selectedIds.add(model.id);
        }
        dialog.updateModal({
          subtitle: buildSubtitle(),
          items: buildItems(),
          statusMessage: selectedIds.size > 0 ? `已全选 ${selectedIds.size} 个模型` : "已取消全选"
        });
        return;
      }

      if (actionKey === "save") {
        const picked = models.filter((model) => selectedIds.has(model.id)).map(toProviderModel);
        if (picked.length === 0) {
          dialog.updateModal({ statusMessage: "✗ 请至少勾选一个模型后再保存" });
          return;
        }
        try {
          switcher.adoptProviderModels(providerId, picked);
          io?.info(`已更新提供商 '${providerId}' 的常驻模型列表（共 ${picked.length} 个）。`);
          dialog.openModal(buildModelsModalSpec(switcher, dialog, io));
          dialog.updateModal({
            statusMessage: `✓ 已保存 ${picked.length} 个常驻模型到 ${provider?.displayName ?? providerId}`
          });
        } catch (err: unknown) {
          dialog.updateModal({ statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}` });
        }
        return;
      }

      if (actionKey === "discover" && selected) {
        const model = byId.get(selected.id);
        if (!model) return;
        try {
          const latestProvider = switcher.getProvider(providerId);
          if (!latestProvider) {
            throw new Error(`未找到提供商 '${providerId}'`);
          }
          if (!latestProvider.models.some((item) => item.id === model.id)) {
            switcher.upsertProvider({
              ...latestProvider,
              models: [...latestProvider.models, toProviderModel(model)]
            });
          }
          const refreshedEntry = switcher
            .listEntries()
            .find((entry) => entry.id === `${providerId}/${model.id}`);
          if (refreshedEntry && (refreshedEntry.thinkingLevels?.length ?? 0) > 0 && dialog.pushModal) {
            dialog.pushModal(buildThinkingModalSpec(switcher, refreshedEntry, dialog, io, true));
            return;
          }
          const res = switcher.switchModel(`${providerId}/${model.id}`);
          dialog.closeModal();
          io?.info(`已采纳并切换模型为 '${res.provider.name}'。`);
        } catch (err: unknown) {
          dialog.updateModal({ statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}` });
        }
      }
    }
  });
}

function openProviderEditFlow(
  switcher: ModelSwitcherService,
  dialog: DialogService,
  io: SlashCommandIo | undefined,
  providerId: string
): void {
  const provider = switcher.getProvider(providerId);
  if (!provider) {
    dialog.updateModal({ statusMessage: `✗ 未找到提供商 '${providerId}'` });
    return;
  }
  const summary = switcher.listProviders().find((item) => item.id === providerId);
  const push = dialog.pushModal ?? dialog.openModal;

  const items: DialogOption[] = [
    {
      id: "models",
      label: "管理常驻模型（查找并勾选可用模型）",
      description: `当前已常驻 ${provider.models.length} 个模型`,
      badge: "推荐"
    },
    {
      id: "key",
      label: "配置 / 更换 API Key",
      description: `${provider.apiKeyEnv ?? "API_KEY"} · ${summary?.maskedApiKey ? `当前: ${summary.maskedApiKey}` : "未配置"}`,
      badge: summary?.maskedApiKey ? "已配置" : "需 Key"
    },
    {
      id: "baseUrl",
      label: "修改 Base URL",
      description: provider.baseUrl
    },
    {
      id: "api",
      label: "修改 API 协议",
      description: provider.api
    },
    {
      id: "thinkingStyle",
      label: "修改思考强度风格",
      description: provider.thinkingStyle ?? "none"
    },
    provider.builtin
      ? {
          id: "reset",
          label: "恢复内置默认配置",
          description: "还原默认 Base URL 与模型列表"
        }
      : {
          id: "delete",
          label: "删除此自定义提供商",
          description: "移除提供商配置与关联凭证"
        }
  ];

  push({
    title: `编辑提供商 · ${provider.displayName}`,
    subtitle: `${provider.id} · ${provider.baseUrl}`,
    size: "medium",
    items,
    footerHint: "↑/↓ 选择 · Enter 编辑 · Esc 返回",
    onSelect: (selected) => {
      const latest = switcher.getProvider(providerId);
      if (!latest) return;

      if (selected.id === "models") {
        void openDiscoveryFlow(switcher, dialog, io, providerId);
        return;
      }

      if (selected.id === "key") {
        const entry = switcher.listEntries().find((e) => e.providerKind === providerId) ?? {
          id: `${providerId}/${latest.models[0]?.id ?? "default"}`,
          providerKind: providerId,
          providerLabel: latest.displayName,
          model: latest.models[0]?.id ?? "default",
          displayName: latest.displayName,
          description: "",
          envNames: [latest.apiKeyEnv ?? "API_KEY"],
          configured: Boolean(summary?.maskedApiKey),
          active: false
        };
        push(buildApiKeyModalSpec(switcher, entry, dialog, io, false));
        return;
      }

      if (selected.id === "baseUrl") {
        push({
          title: `修改 Base URL · ${latest.displayName}`,
          subtitle: `当前: ${latest.baseUrl}`,
          size: "compact",
          initialQuery: latest.baseUrl,
          inputPlaceholder: "https://api.example.com/v1",
          footerHint: "Enter 保存 · Ctrl+U 清空 · Esc 返回",
          onSubmitInput: (value) => {
            const clean = value.trim();
            if (!/^https?:\/\//i.test(clean)) {
              dialog.updateModal({ statusMessage: "✗ Base URL 必须以 http:// 或 https:// 开头" });
              return;
            }
            try {
              switcher.upsertProvider({ ...latest, baseUrl: clean });
              dialog.popModal?.();
              dialog.updateModal({ statusMessage: `✓ 已更新 Base URL 为 ${clean}` });
            } catch (err: unknown) {
              dialog.updateModal({ statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}` });
            }
          }
        });
        return;
      }

      if (selected.id === "api") {
        const protocols: Array<{ id: ModelProviderConfig["api"]; label: string; description: string }> = [
          { id: "openai-completions", label: "OpenAI 兼容", description: "GET /models · Bearer 鉴权" },
          { id: "anthropic-messages", label: "Anthropic Messages", description: "GET /v1/models · x-api-key" },
          { id: "google-generative-ai", label: "Gemini API", description: "GET /models · x-goog-api-key" }
        ];
        push({
          title: `选择 API 协议 · ${latest.displayName}`,
          size: "compact",
          items: protocols.map((p) => ({
            id: p.id,
            label: p.label,
            description: p.description,
            badge: p.id === latest.api ? "✓ 当前" : undefined
          })),
          onSelect: (chosen) => {
            const found = protocols.find((p) => p.id === chosen.id);
            if (!found) return;
            switcher.upsertProvider({ ...latest, api: found.id });
            dialog.popModal?.();
            dialog.updateModal({ statusMessage: `✓ 已更新协议为 ${found.label}` });
          }
        });
        return;
      }

      if (selected.id === "thinkingStyle") {
        const styles: Array<{ id: NonNullable<ModelProviderConfig["thinkingStyle"]>; label: string; description: string }> = [
          { id: "deepseek-effort", label: "多档思考强度 (deepseek-effort)", description: "支持 默认/关闭/开启/低/中/高/最高" },
          { id: "toggle", label: "思考开关 (toggle)", description: "支持 默认/开启/关闭" },
          { id: "none", label: "自动推导 / 无显式参数 (none)", description: "按模型名称自动推导推理能力" }
        ];
        push({
          title: `思考强度风格 · ${latest.displayName}`,
          size: "compact",
          items: styles.map((st) => ({
            id: st.id,
            label: st.label,
            description: st.description,
            badge: st.id === (latest.thinkingStyle ?? "none") ? "✓ 当前" : undefined
          })),
          onSelect: (chosen) => {
            const found = styles.find((st) => st.id === chosen.id);
            if (!found) return;
            switcher.upsertProvider({ ...latest, thinkingStyle: found.id });
            dialog.popModal?.();
            dialog.updateModal({ statusMessage: `✓ 已更新思考风格为 ${found.id}` });
          }
        });
        return;
      }

      if (selected.id === "reset") {
        switcher.resetProvider(providerId);
        io?.info(`已将提供商 '${providerId}' 恢复为默认配置。`);
        dialog.openModal(buildModelsModalSpec(switcher, dialog, io));
        dialog.updateModal({ statusMessage: `✓ 已恢复 ${providerId} 默认配置` });
        return;
      }

      if (selected.id === "delete") {
        switcher.deleteProvider(providerId);
        io?.info(`已删除自定义提供商 '${providerId}'。`);
        dialog.openModal(buildModelsModalSpec(switcher, dialog, io));
        dialog.updateModal({ statusMessage: `✓ 已删除提供商 ${providerId}` });
      }
    }
  });
}

function openProviderAddFlow(switcher: ModelSwitcherService, dialog: DialogService, io?: SlashCommandIo): void {
  const openStep = (spec: ModalSpec): void => {
    dialog.openModal(spec);
  };

  const openApiKeyStep = (providerId: string, baseUrl: string, api: ModelProviderConfig["api"]): void => {
    openStep({
      title: "添加/编辑提供商 (4/4)",
      subtitle: `${providerId} · API Key（留空则使用环境变量）`,
      size: "compact",
      inputPlaceholder: "粘贴 API Key（可留空）",
      maskInput: true,
      footerHint: "Enter 保存并查找可用模型 · Esc 取消",
      onSubmitInput: (value) => {
        try {
          const existing = switcher.getProvider(providerId);
          const config: ModelProviderConfig = {
            ...(existing ?? {
              id: providerId,
              displayName: providerId,
              api,
              baseUrl,
              thinkingStyle: "none",
              models: []
            }),
            id: providerId,
            api,
            baseUrl
          };
          const clean = value.trim();
          switcher.upsertProvider(config, clean === "" ? undefined : clean);
          void openDiscoveryFlow(switcher, dialog, io, providerId);
        } catch (err: unknown) {
          dialog.updateModal({ statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}` });
        }
      }
    });
  };

  const openProtocolStep = (providerId: string, baseUrl: string): void => {
    const options: Array<{ id: ModelProviderConfig["api"]; label: string; description: string }> = [
      { id: "openai-completions", label: "OpenAI 兼容", description: "GET /models · Bearer 鉴权" },
      { id: "anthropic-messages", label: "Anthropic Messages", description: "GET /v1/models · x-api-key" },
      { id: "google-generative-ai", label: "Gemini API", description: "GET /models · x-goog-api-key" }
    ];
    openStep({
      title: "添加/编辑提供商 (3/4)",
      subtitle: `${providerId} · ${baseUrl} · 选择 API 协议`,
      size: "compact",
      items: options.map((option) => ({ id: option.id, label: option.label, description: option.description })),
      footerHint: "↑/↓ 选择 · Enter 下一步 · Esc 取消",
      onSelect: (selected) => {
        const found = options.find((option) => option.id === selected.id);
        if (found) {
          openApiKeyStep(providerId, baseUrl, found.id);
        }
      }
    });
  };

  const openBaseUrlStep = (providerId: string): void => {
    openStep({
      title: "添加/编辑提供商 (2/4)",
      subtitle: `${providerId} · 输入 API Base URL`,
      size: "compact",
      inputPlaceholder: "例如 https://gateway.example.com/v1",
      footerHint: "Enter 下一步 · Esc 取消",
      onSubmitInput: (value) => {
        const clean = value.trim();
        if (!/^https?:\/\//i.test(clean)) {
          dialog.updateModal({ statusMessage: "✗ Base URL 必须以 http:// 或 https:// 开头" });
          return;
        }
        openProtocolStep(providerId, clean);
      }
    });
  };

  openStep({
    title: "添加/编辑提供商 (1/4)",
    subtitle: "输入 Provider ID（小写字母开头，仅含小写字母/数字/连字符）",
    size: "compact",
    inputPlaceholder: "例如 my-gateway",
    footerHint: "Enter 下一步 · Esc 取消",
    onSubmitInput: (value) => {
      const clean = value.trim();
      if (!/^[a-z][a-z0-9-]*$/.test(clean)) {
        dialog.updateModal({ statusMessage: "✗ Provider ID 格式非法" });
        return;
      }
      openBaseUrlStep(clean);
    }
  });
}

export function buildModelsModalSpec(
  switcher: ModelSwitcherService,
  dialog?: DialogService,
  io?: SlashCommandIo
): ModalSpec {
  const entries = switcher.listEntries();
  const items = buildModelsItems(entries);
  const findEntry = (id: string): ModelCatalogEntry | undefined =>
    switcher.listEntries().find((e) => e.id === id);
  const activeProviderId = (): string | undefined => {
    const active = switcher.listEntries().find((entry) => entry.active);
    if (active) return active.providerKind;
    return switcher.listProviders()[0]?.id;
  };

  return {
    title: "模型与提供商 (Models)",
    subtitle: `共 ${entries.length} 个模型 · ${switcher.listProviders().length} 个提供商`,
    size: "medium",
    searchable: true,
    items,
    actions: [
      { key: "set_key", label: "ctrl+k Key" },
      { key: "edit_provider", label: "ctrl+e 编辑" },
      { key: "discover", label: "ctrl+f 查模型" },
      { key: "add_provider", label: "ctrl+n 加提供商" }
    ],
    footerHint: "Enter 切换 · Ctrl+K 配Key · Ctrl+E 编辑提供商 · Ctrl+F 查模型 · Ctrl+N 加提供商",
    onAction: (actionKey, selected) => {
      if (!dialog) return;
      if (actionKey === "add_provider") {
        openProviderAddFlow(switcher, dialog, io);
        return;
      }
      if (actionKey === "edit_provider") {
        const entry = selected && !selected.isHeader ? findEntry(selected.id) : undefined;
        const providerId = entry?.providerKind ?? activeProviderId();
        if (!providerId) {
          dialog.updateModal({ statusMessage: "✗ 当前没有可编辑的提供商" });
          return;
        }
        openProviderEditFlow(switcher, dialog, io, providerId);
        return;
      }
      if (actionKey === "discover") {
        if (selected?.isHeader) return;
        const entry = selected ? findEntry(selected.id) : undefined;
        const providerId = entry?.providerKind ?? activeProviderId();
        if (!providerId) {
          dialog.updateModal({ statusMessage: "✗ 当前没有可探测的提供商" });
          return;
        }
        void openDiscoveryFlow(switcher, dialog, io, providerId);
        return;
      }
      if (actionKey !== "set_key" || !selected || selected.isHeader) {
        return;
      }
      const entry = findEntry(selected.id);
      if (!entry || entry.envNames.length === 0) {
        dialog.updateModal({ statusMessage: "当前模型无需配置 API Key" });
        return;
      }
      const push = dialog.pushModal ?? dialog.openModal;
      push(buildApiKeyModalSpec(switcher, entry, dialog, io, false));
    },
    onSelect: (selected) => {
      if (selected.isHeader) return;
      const entry = findEntry(selected.id);
      if (entry && !entry.configured && entry.envNames.length > 0 && dialog?.pushModal) {
        dialog.pushModal(buildApiKeyModalSpec(switcher, entry, dialog, io, true));
        return;
      }
      if (entry && (entry.thinkingLevels?.length ?? 0) > 0 && entry.configured && dialog?.pushModal) {
        dialog.pushModal(buildThinkingModalSpec(switcher, entry, dialog, io, true));
        return;
      }
      try {
        const switched = switcher.switchModel(selected.id);
        dialog?.closeModal();
        io?.info(`已切换模型为 '${switched.provider.name}'。`);
      } catch (err: unknown) {
        dialog?.updateModal({
          statusMessage: `✗ ${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
  };
}

export function openDiscoveryFlowModal(
  switcher: ModelSwitcherService,
  dialog: DialogService,
  io: SlashCommandIo | undefined,
  providerId: string
): void {
  void openDiscoveryFlow(switcher, dialog, io, providerId);
}
