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
  PermissionServiceKey,
  PolicyServiceKey,
  type PermissionPolicyMode,
  type PolicyDecision
} from "../contracts/services.ts";
import { computeArgsHash } from "./policy-local.ts";
import { buildFileDiffPreview } from "../tools/diff.ts";
import { buildEditDiffPreview } from "../tools/files-edit.ts";

export interface ModePolicyConfig {
  readOnlyTools: string[];
  buildTools: string[];
  requireApprovalInBuild: boolean;
}

const DEFAULT_READ_ONLY_TOOLS = [
  "calculator",
  "list_files",
  "read_file",
  "glob",
  "grep",
  "update_plan",
  "inspect_plugin_contracts"
];

const DEFAULT_BUILD_TOOLS = ["write_file", "edit_file", "scaffold_plugin", "run_command"];

const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|\s)rm\s+-rf\s+\/(\s|$)/i,
  /(^|\s)format\s+[a-z]:/i,
  /(^|\s)mkfs(\.\w+)?(\s|$)/i,
  /(^|\s)shutdown(\s|$)/i,
  /(^|\s)del\s+\/[sqf]/i,
  /(^|\s)rd\s+\/s\s+\/q\s+[a-z]:\\/i
];

const SAFE_COMMAND_PATTERNS: readonly RegExp[] = [
  /^git\s+(status|diff|log|branch|show)(\s|$)/i,
  /^npm\s+(run\s+typecheck|test)(\s|$)/i,
  /^node\s+--test(\s|$)/i,
  /^(ls|dir|pwd|whoami)(\s|$)/i
];

function isSafeAutoCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed === "" || /[;&|><`$]/.test(trimmed)) {
    return false;
  }
  return SAFE_COMMAND_PATTERNS.some((re) => re.test(trimmed));
}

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
    optionalRequires: [ModeServiceKey, ApprovalPortKey, PermissionServiceKey],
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
      const permissionService = ctx.getOptional(PermissionServiceKey);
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

            const permMode: PermissionPolicyMode =
              permissionService?.getPermissionMode() ??
              (config.requireApprovalInBuild ? "ask" : "allow-all");

            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }

            const needsApproval =
              permMode === "ask" ||
              (permMode === "auto-safe" &&
                toolName === "run_command" &&
                !isSafeAutoCommand(typeof args["command"] === "string" ? args["command"] : ""));

            if (needsApproval) {
              if (!approval) {
                return {
                  decision: "deny",
                  reason: `策略拒绝: 当前权限档位 '${permMode}' 需要人工审批 '${toolName}'，但未装配 ApprovalPort`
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
              let diffLines: string[] | undefined;
              if (
                toolName === "write_file" &&
                typeof args["path"] === "string" &&
                typeof args["content"] === "string"
              ) {
                diffLines = await buildFileDiffPreview(process.cwd(), args["path"], args["content"]);
              } else if (
                toolName === "edit_file" &&
                typeof args["path"] === "string" &&
                typeof args["target"] === "string" &&
                typeof args["replacement"] === "string"
              ) {
                diffLines = await buildEditDiffPreview(
                  process.cwd(),
                  args["path"],
                  args["target"],
                  args["replacement"],
                  args["replaceAll"] === true
                );
              }
              const approved = await approval.requestApproval(
                {
                  toolName,
                  targetScope: target,
                  summary: `Build 模式执行 '${toolName}' -> '${target}'`,
                  argsHash: computeArgsHash(toolName, args),
                  diffLines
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
