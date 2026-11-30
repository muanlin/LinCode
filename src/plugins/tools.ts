/**
 * LinCode - 工具注册与统一执行流水线插件 (tools)
 *
 * 依赖 PolicyServiceKey，提供 ToolRegistryKey 与 ToolExecutorKey。
 * 所有工具调用必须经过统一流水线：查表 -> 参数 JSON 校验 -> 策略评估 -> 超时执行。
 */

import { PLUGIN_API_VERSION, type Disposer, type PluginDefinition } from "../contracts/plugin.ts";
import {
  PolicyServiceKey,
  ToolExecutorKey,
  ToolRegistryKey,
  type ToolExecutor,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ModelToolSpec } from "../contracts/model.ts";
import type { ToolCall, ToolDefinition, ToolResult } from "../contracts/tool.ts";
import { validateToolArguments } from "../tools/schema-validator.ts";

export interface ToolsPluginConfig {
  toolTimeoutMs: number;
}

function parseArgs(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("工具参数不是合法的 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("工具参数根节点必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

export function createToolsPlugin(): PluginDefinition<ToolsPluginConfig> {
  return {
    id: "tools",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [PolicyServiceKey],
    provides: [ToolRegistryKey, ToolExecutorKey],

    validateConfig(raw: unknown): ToolsPluginConfig {
      if (typeof raw === "object" && raw !== null && "toolTimeoutMs" in raw) {
        const ms = (raw as { toolTimeoutMs: unknown }).toolTimeoutMs;
        if (typeof ms === "number" && ms > 0) {
          return { toolTimeoutMs: ms };
        }
      }
      return { toolTimeoutMs: 10_000 };
    },

    activate(ctx, config) {
      const policy = ctx.get(PolicyServiceKey);
      const map = new Map<string, ToolDefinition>();

      const registry: ToolRegistry = {
        register(tool: ToolDefinition): Disposer {
          if (map.has(tool.name)) {
            throw new Error(`工具 '${tool.name}' 已注册，禁止重复注册`);
          }
          map.set(tool.name, tool);
          let removed = false;
          return () => {
            if (removed) {
              return;
            }
            removed = true;
            if (map.get(tool.name) === tool) {
              map.delete(tool.name);
            }
          };
        },

        list(): ToolDefinition[] {
          return Array.from(map.values());
        },

        listSpecs(): ModelToolSpec[] {
          return Array.from(map.values()).map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
          }));
        },

        get(name: string): ToolDefinition | undefined {
          return map.get(name);
        }
      };

      const executor: ToolExecutor = {
        async execute(call: ToolCall, signal?: AbortSignal): Promise<ToolResult> {
          const tool = map.get(call.name);
          if (!tool) {
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: 未知工具 '${call.name}'`
            };
          }

          try {
            const args = parseArgs(call.rawArguments);
            validateToolArguments(tool.parameters, args);
            const decision = await policy.evaluate(call.name, args, signal);
            if (decision.decision === "deny") {
              return {
                callId: call.id,
                toolName: call.name,
                ok: false,
                output: decision.reason ?? `策略拒绝执行工具 '${call.name}'`
              };
            }

            const timeoutSignal = AbortSignal.timeout(config.toolTimeoutMs);
            const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
            const output = await tool.execute(args, combined);
            return {
              callId: call.id,
              toolName: call.name,
              ok: true,
              output
            };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              callId: call.id,
              toolName: call.name,
              ok: false,
              output: `错误: ${msg}`
            };
          }
        }
      };

      ctx.provide(ToolRegistryKey, registry);
      ctx.provide(ToolExecutorKey, executor);
    }
  };
}
