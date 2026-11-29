/**
 * LinCode - 模式感知权限策略插件 (policy-mode)
 *
 * 根据当前 ModeService 运行模式控制工具执行权限：
 * - Plan 模式（默认）：仅放行只读/检索/契约查询工具，拒绝修改文件、插件、客户端或执行终端命令。
 * - Build 模式：放行受控文件写入、插件脚手架与终端命令执行工具（仍受 path-guard 与高危命令拦截保护），
 *   可选配置 requireApprovalInBuild 以在 Build 模式下叠加人类审批。
 */

import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  ModeServiceKey,
  PolicyServiceKey,
  type PolicyDecision
} from "../contracts/services.ts";
import { computeArgsHash } from "./policy-local.ts";

export interface ModePolicyConfig {
  readOnlyTools: string[];
  buildTools: string[];
  requireApprovalInBuild: boolean;
}

const DEFAULT_READ_ONLY_TOOLS = [
  "calculator",
  "list_files",
  "read_file",
  "inspect_plugin_contracts"
];

const DEFAULT_BUILD_TOOLS = ["write_file", "scaffold_plugin", "run_command"];

const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|\s)rm\s+-rf\s+\/(\s|$)/i,
  /(^|\s)format\s+[a-z]:/i,
  /(^|\s)mkfs(\.\w+)?(\s|$)/i,
  /(^|\s)shutdown(\s|$)/i,
  /(^|\s)del\s+\/[sqf]/i,
  /(^|\s)rd\s+\/s\s+\/q\s+[a-z]:\\/i
];

function parseStringList(raw: unknown, fallback: string[]): string[] {
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return [...raw];
  }
  return [...fallback];
}

export function createModePolicyPlugin(): PluginDefinition<ModePolicyConfig> {
  return {
    id: "policy-mode",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    optionalRequires: [ModeServiceKey, ApprovalPortKey],
    provides: [PolicyServiceKey],

    validateConfig(raw: unknown): ModePolicyConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      return {
        readOnlyTools: parseStringList(r["readOnlyTools"], DEFAULT_READ_ONLY_TOOLS),
        buildTools: parseStringList(r["buildTools"], DEFAULT_BUILD_TOOLS),
        requireApprovalInBuild: r["requireApprovalInBuild"] === true
      };
    },

    activate(ctx, config) {
      const modeService = ctx.getOptional(ModeServiceKey);
      const approval = ctx.getOptional(ApprovalPortKey);
      const readOnlySet = new Set(config.readOnlyTools);
      const buildSet = new Set(config.buildTools);

      ctx.provide(PolicyServiceKey, {
        async evaluate(
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal
        ): Promise<PolicyDecision> {
          if (readOnlySet.has(toolName)) {
            return { decision: "allow" };
          }

          const currentMode = modeService?.getMode() ?? "plan";
          if (buildSet.has(toolName)) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行 '${toolName}'（请先通过 /mode build、/build 或 Tab 切换到 Build 模式）`
              };
            }

            if (toolName === "run_command") {
              const cmd = typeof args["command"] === "string" ? args["command"] : "";
              for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
                if (pattern.test(cmd)) {
                  return {
                    decision: "deny",
                    reason: `策略拒绝: 终端命令包含高危破坏性操作，已拦截`
                  };
                }
              }
            }

            if (config.requireApprovalInBuild) {
              if (!approval) {
                return {
                  decision: "deny",
                  reason: `策略拒绝: Build 模式配置了人类审批，但未装配 ApprovalPort`
                };
              }
              const target =
                typeof args["path"] === "string"
                  ? args["path"]
                  : typeof args["targetPath"] === "string"
                    ? args["targetPath"]
                    : typeof args["command"] === "string"
                      ? args["command"]
                      : "(build-target)";
              const approved = await approval.requestApproval(
                {
                  toolName,
                  targetScope: target,
                  summary: `Build 模式执行 '${toolName}' -> '${target}'`,
                  argsHash: computeArgsHash(toolName, args)
                },
                signal
              );
              if (!approved || signal?.aborted) {
                return {
                  decision: "deny",
                  reason: `审批拒绝: 未批准 Build 模式执行 '${toolName}'`
                };
              }
            }

            return { decision: "allow" };
          }

          return {
            decision: "deny",
            reason: `策略拒绝: 默认禁止执行未授权工具 '${toolName}'`
          };
        }
      });
    }
  };
}
