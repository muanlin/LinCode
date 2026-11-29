/**
 * LinCode - 插件依赖图校验与拓扑排序
 *
 * 在执行任何插件的 activate() 之前，静态校验：
 * 1. 插件 ID 唯一性
 * 2. apiVersion 兼容性
 * 3. 单值服务提供者不冲突
 * 4. 必需依赖均存在提供者
 * 5. 无循环依赖（存在环时输出完整环路链）
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";

export interface PluginRegistration<TConfig = unknown> {
  plugin: PluginDefinition<TConfig>;
  config?: unknown;
}

export function resolveActivationOrder(
  registrations: readonly PluginRegistration[]
): PluginRegistration[] {
  const byId = new Map<string, PluginRegistration>();
  const providerByService = new Map<string, string>();

  // 1. 校验 ID 唯一性、API 版本与服务提供者唯一性
  for (const reg of registrations) {
    const { plugin } = reg;
    if (byId.has(plugin.id)) {
      throw new Error(`插件 ID 重复: '${plugin.id}'`);
    }
    if (plugin.apiVersion !== PLUGIN_API_VERSION) {
      throw new Error(
        `插件 '${plugin.id}' 的 apiVersion '${plugin.apiVersion}' 不受支持（当前运行时要求 '${PLUGIN_API_VERSION}'）`
      );
    }
    byId.set(plugin.id, reg);

    for (const service of plugin.provides ?? []) {
      const existingOwner = providerByService.get(service.id);
      if (existingOwner !== undefined) {
        throw new Error(
          `服务提供者冲突: 服务 '${service.id}' 同时由 '${existingOwner}' 与 '${plugin.id}' 提供`
        );
      }
      providerByService.set(service.id, plugin.id);
    }
  }

  // 2. 构建有向依赖边：consumer -> providers
  const depsOf = new Map<string, string[]>();
  const sortedIds = Array.from(byId.keys()).sort((a, b) => a.localeCompare(b));

  for (const id of sortedIds) {
    const reg = byId.get(id)!;
    const deps: string[] = [];
    for (const req of reg.plugin.requires ?? []) {
      const owner = providerByService.get(req.id);
      if (owner === undefined) {
        throw new Error(
          `缺少必需服务: 插件 '${id}' 依赖 '${req.id}'，但没有任何已注册插件提供该服务`
        );
      }
      if (owner === id) {
        throw new Error(`循环依赖: 插件 '${id}' 不能依赖自己提供的服务 '${req.id}'`);
      }
      if (!deps.includes(owner)) {
        deps.push(owner);
      }
    }
    for (const optReq of reg.plugin.optionalRequires ?? []) {
      const owner = providerByService.get(optReq.id);
      if (owner === undefined) {
        continue;
      }
      if (owner === id) {
        throw new Error(`循环依赖: 插件 '${id}' 不能依赖自己提供的服务 '${optReq.id}'`);
      }
      if (!deps.includes(owner)) {
        deps.push(owner);
      }
    }
    deps.sort((a, b) => a.localeCompare(b));
    depsOf.set(id, deps);
  }

  // 3. DFS 拓扑排序与环检测（0 = 未访问, 1 = 访问中, 2 = 已完成）
  const visitState = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const orderedIds: string[] = [];

  const dfs = (id: string): void => {
    const state = visitState.get(id) ?? 0;
    if (state === 2) {
      return;
    }
    if (state === 1) {
      const cycleStart = stack.indexOf(id);
      const cycleChain = [...stack.slice(cycleStart), id].join(" -> ");
      throw new Error(`检测到插件循环依赖: ${cycleChain}`);
    }

    visitState.set(id, 1);
    stack.push(id);

    for (const depId of depsOf.get(id) ?? []) {
      dfs(depId);
    }

    stack.pop();
    visitState.set(id, 2);
    orderedIds.push(id);
  };

  for (const id of sortedIds) {
    dfs(id);
  }

  return orderedIds.map((id) => byId.get(id)!);
}
