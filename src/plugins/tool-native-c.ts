/**
 * LinCode - C/C++ 原生扩展工具桥接插件 (tool-native-c)
 *
 * 将外部 C/C++ 子进程（NDJSON stdio 协议）提供的能力注册为标准 ToolDefinition，
 * 纳入 ToolRegistryKey 与统一策略/审批流水线。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import { ToolRegistryKey } from "../contracts/services.ts";
import type { JsonSchemaObject } from "../contracts/tool.ts";
import {
  NativeBridgeClient,
  type NativeToolSpec,
  type NativeWorkerConfig
} from "../tools/native-bridge.ts";

export interface NativeCPluginConfig {
  workers: NativeWorkerConfig[];
}

function parseToolSpec(raw: unknown, label: string): NativeToolSpec {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`tool-native-c ${label} 必须是对象`);
  }
  const r = raw as Record<string, unknown>;
  const name = typeof r["name"] === "string" ? r["name"].trim() : "";
  if (!name) {
    throw new Error(`tool-native-c ${label}.name 必须是非空字符串`);
  }
  const description = typeof r["description"] === "string" ? r["description"] : `原生扩展工具 ${name}`;
  const parameters: JsonSchemaObject =
    typeof r["parameters"] === "object" && r["parameters"] !== null
      ? (r["parameters"] as JsonSchemaObject)
      : { type: "object", properties: {}, required: [] };
  return { name, description, parameters };
}

function parseWorkerConfig(raw: unknown, idx: number): NativeWorkerConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`tool-native-c workers[${idx}] 必须是对象`);
  }
  const r = raw as Record<string, unknown>;
  const id = typeof r["id"] === "string" && r["id"].trim() ? r["id"].trim() : `worker-${idx}`;
  const command = typeof r["command"] === "string" ? r["command"].trim() : "";
  const args = Array.isArray(r["args"])
    ? r["args"].filter((a): a is string => typeof a === "string")
    : [];
  if (!command) {
    throw new Error(`tool-native-c workers[${idx}].command 必须是非空字符串`);
  }
  if (!Array.isArray(r["tools"]) || r["tools"].length === 0) {
    throw new Error(`tool-native-c workers[${idx}].tools 必须是非空数组`);
  }
  const tools = r["tools"].map((t, tIdx) => parseToolSpec(t, `workers[${idx}].tools[${tIdx}]`));
  const timeoutMs =
    typeof r["timeoutMs"] === "number" && Number.isFinite(r["timeoutMs"]) && r["timeoutMs"] > 0
      ? Math.floor(r["timeoutMs"])
      : 10_000;
  const maxOutputBytes =
    typeof r["maxOutputBytes"] === "number" &&
    Number.isFinite(r["maxOutputBytes"]) &&
    r["maxOutputBytes"] > 0
      ? Math.floor(r["maxOutputBytes"])
      : 32_768;
  const allowedEnvKeys = Array.isArray(r["allowedEnvKeys"])
    ? r["allowedEnvKeys"].filter((k): k is string => typeof k === "string")
    : undefined;

  return { id, command, args, tools, timeoutMs, maxOutputBytes, allowedEnvKeys };
}

export function createNativeCToolPlugin(): PluginDefinition<NativeCPluginConfig> {
  return {
    id: "tool-native-c",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    requires: [ToolRegistryKey],

    validateConfig(raw: unknown): NativeCPluginConfig {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("tool-native-c 配置必须是对象");
      }
      const r = raw as Record<string, unknown>;
      const workers = Array.isArray(r["workers"])
        ? r["workers"].map((w, idx) => parseWorkerConfig(w, idx))
        : [parseWorkerConfig(raw, 0)];
      return { workers };
    },

    activate(ctx, config) {
      const registry = ctx.get(ToolRegistryKey);

      for (const worker of config.workers) {
        const client = new NativeBridgeClient(worker, (line) => {
          ctx.logger.warn(`[native-c:${worker.id}] stderr: ${line}`);
        });
        ctx.onDispose(() => {
          client.close();
        });

        for (const tool of worker.tools) {
          ctx.onDispose(
            registry.register({
              name: tool.name,
              description: `[Native:${worker.id}] ${tool.description}`,
              parameters: tool.parameters,
              async execute(args, signal) {
                return await client.callTool(tool.name, args, signal);
              }
            })
          );
        }
      }
    }
  };
}
