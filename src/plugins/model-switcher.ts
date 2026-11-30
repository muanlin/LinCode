/**
 * LinCode - 独立模型切换插件 (model-switcher)
 *
 * 依赖 ModelProviderKey 作为初始模型来源，向容器提供 ModelSwitcherKey，
 * 并向 CommandRegistry（若已装配）注册 `/models` 命令，支持在交互弹窗或
 * 命令行下按提供商分组切换运行时模型（通过 `model:switched` 事件广播）。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import type { ModelProvider } from "../contracts/model.ts";
import {
  CommandRegistryKey,
  DialogServiceKey,
  ModelProviderKey,
  ModelSwitcherKey,
  type DialogOption,
  type DialogService,
  type ModalSpec,
  type ModelSwitcherService,
  type SlashCommandIo
} from "../contracts/services.ts";
import { ModelCatalog } from "../model/model-catalog.ts";

export function buildModelsModalSpec(
  switcher: ModelSwitcherService,
  dialog?: DialogService,
  io?: SlashCommandIo
): ModalSpec {
  const entries = switcher.listEntries();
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

    const badge = entry.active
      ? "✓ 当前"
      : entry.configured
        ? "就绪"
        : `需 ${entry.envNames[0] ?? "API_KEY"}`;

    items.push({
      id: entry.id,
      label: entry.model,
      description: entry.description,
      badge
    });
  }

  return {
    title: "切换模型与提供商 (Models)",
    subtitle: `当前: ${switcher.getCurrentModel().name} · 共 ${entries.length} 个模型`,
    searchable: true,
    items,
    footerHint: "↑/↓ 选择模型 · 输入关键词过滤 · Enter 立即切换 · Esc 关闭",
    onSelect: (selected) => {
      if (selected.isHeader) {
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

export function createModelSwitcherPlugin(): PluginDefinition {
  return {
    id: "model-switcher",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ModelProviderKey],
    optionalRequires: [CommandRegistryKey, DialogServiceKey],
    provides: [ModelSwitcherKey],

    activate(ctx) {
      const initialModel = ctx.get(ModelProviderKey);
      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      const catalog = new ModelCatalog(initialModel);
      const listeners = new Set<(provider: ModelProvider) => void>();

      const service: ModelSwitcherService = {
        getCurrentModel() {
          return catalog.getCurrentProvider();
        },
        listEntries() {
          return catalog.listEntries();
        },
        switchModel(target: string) {
          const result = catalog.switchModel(target);
          for (const listener of [...listeners]) {
            try {
              listener(result.provider);
            } catch {
              // 观察者异常不阻断切换流程
            }
          }
          void ctx
            .emit("model:switched", {
              provider: result.provider,
              name: result.provider.name,
              presetId: result.entry.id
            })
            .catch(() => {});
          return result;
        },
        onChange(listener: (provider: ModelProvider) => void): Disposer {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        }
      };

      ctx.provide(ModelSwitcherKey, service);
      ctx.onDispose(() => {
        listeners.clear();
      });

      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/models",
            aliases: ["/model"],
            description: "切换模型与提供商",
            usage: "/models [模型ID]",
            execute: ({ rawArgs, io }) => {
              const target = rawArgs.trim();
              if (target !== "") {
                try {
                  const res = service.switchModel(target);
                  io.info(`已切换模型为 '${res.provider.name}'。`);
                } catch (err: unknown) {
                  io.error(err instanceof Error ? err.message : String(err));
                }
                return;
              }

              if (dialog) {
                dialog.openModal(buildModelsModalSpec(service, dialog, io));
                return;
              }

              const entries = service.listEntries();
              io.raw("");
              io.raw(`可用提供商与模型 (当前: ${service.getCurrentModel().name}):`);
              let lastProvider = "";
              for (const entry of entries) {
                if (entry.providerLabel !== lastProvider) {
                  io.raw(`  [${entry.providerLabel}]`);
                  lastProvider = entry.providerLabel;
                }
                const mark = entry.active ? "*" : " ";
                const status = entry.configured
                  ? "就绪"
                  : `需 ${entry.envNames[0] ?? "API_KEY"}`;
                io.raw(`    ${mark} ${entry.id}  (${status})  ${entry.description}`);
              }
              io.raw("  用法: /models <模型ID>（例如 /models deepseek/deepseek-chat）");
              io.raw("");
            }
          })
        );
      }
    }
  };
}
