/**
 * LinCode - P7 受控本地权限策略插件 (policy-local)
 *
 * 1. 只读/计算工具直接放行；
 * 2. 写入工具 (write_file) 必须经过 ApprovalPort 单次审批，并绑定目标路径与参数 SHA-256 摘要；
 * 3. 未在白名单内的未知工具默认拒绝。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import {
  ApprovalPortKey,
  PolicyServiceKey,
  type PolicyDecision
} from "../contracts/services.ts";
import { planFiles } from "../tools/file-operations.ts";
import { computeArgsHash } from "../tools/approval-hash.ts";
import { buildFileDiffPreview } from "../tools/diff.ts";
import { buildEditDiffPreview, parseEditOperations } from "../tools/files-edit.ts";

export { computeArgsHash };

const READ_ONLY_TOOLS = new Set([
  "calculator",
  "list_files",
  "file_info",
  "compare_files",
  "read_file",
  "read_document",
  "glob",
  "grep",
  "update_plan",
  "question",
  "inspect_plugin_contracts",
  "validate_plugin",
  "session_list",
  "session_search",
  "session_fork",
  "list_subagents",
  "cancel_subagent",
  "team_status",
  "job_output",
  "wait_for_job",
  "list_jobs",
  "discover_tools",
  "read_tool_output",
  "rag_search",
  "rag_reindex",
  "web_search",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_get_prompt"
]);

const TEAM_LOCAL_APPROVAL_TOOLS = new Set([
  "team_create",
  "team_add_member",
  "team_remove_member",
  "team_create_task",
  "team_dispatch",
  "team_reassign_task",
  "team_accept_task",
  "team_control",
  "team_handle_scope_request",
  "team_update_task",
  "team_send_message",
  "team_request_scope"
]);

export function createLocalPolicyPlugin(rootDir = process.cwd()): PluginDefinition {
  return definePlugin({
    id: "policy-local",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "本地权限策略",
    description: "为本地工作区提供基础审批与安全执行边界。",
    category: "core",
    requires: [ApprovalPortKey],
    provides: [PolicyServiceKey],

    activate(ctx) {
      const approval = ctx.get(ApprovalPortKey);

      ctx.provide(PolicyServiceKey, {
        async evaluate(
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal
        ): Promise<PolicyDecision> {
          if (READ_ONLY_TOOLS.has(toolName)) {
            return { decision: "allow" };
          }

          if (toolName === "copy_file" || toolName === "move_file" || toolName === "create_directory") {
            const move = toolName === "move_file";
            let targetScope: string;
            try {
              targetScope = (await planFiles(toolName, args, { rootDir }, signal, true)).scope;
            } catch (err: unknown) {
              return { decision: "deny", reason: err instanceof Error ? err.message : String(err) };
            }
            const approved = await approval.requestApproval({
              toolName,
              targetScope,
              summary: `${toolName} ${targetScope}`,
              argsHash: computeArgsHash(toolName, args),
              kind: move ? "delete" : "standard",
              requireExplicitConfirm: move
            }, signal);
            return approved && !signal?.aborted
              ? { decision: "allow" }
              : { decision: "deny", reason: `审批拒绝: ${targetScope}` };
          }

          if (toolName === "write_file") {
            const targetPath = typeof args["path"] === "string" ? args["path"] : "(未知路径)";
            const content = typeof args["content"] === "string" ? args["content"] : "";
            const preview = content.length > 80 ? `${content.slice(0, 80)}...` : content;
            const argsHash = computeArgsHash(toolName, args);

            const diffLines =
              typeof args["path"] === "string"
                ? await buildFileDiffPreview(rootDir, targetPath, content)
                : undefined;

            const approved = await approval.requestApproval(
              {
                toolName,
                targetScope: targetPath,
                summary: `写入文件 '${targetPath}' (${Buffer.byteLength(content, "utf-8")} 字节)，预览: ${JSON.stringify(preview)}`,
                argsHash,
                diffLines
              },
              signal
            );

            if (!approved || signal?.aborted) {
              return {
                decision: "deny",
                reason: `审批拒绝: 未批准向 '${targetPath}' 写入文件`
              };
            }
            return { decision: "allow" };
          }

          if (toolName === "edit_file") {
            const targetPath = typeof args["path"] === "string" ? args["path"] : "(未知路径)";
            const target = typeof args["target"] === "string" ? args["target"] : "";
            const replacement = typeof args["replacement"] === "string" ? args["replacement"] : "";
            const replaceAll = args["replaceAll"] === true;
            const argsHash = computeArgsHash(toolName, args);
            let diffLines: string[] | undefined;
            if (typeof args["path"] === "string") {
              if (Array.isArray(args["edits"])) {
                try {
                  diffLines = await buildEditDiffPreview(
                    rootDir,
                    targetPath,
                    parseEditOperations(args["edits"])
                  );
                } catch (err: unknown) {
                  const msg = err instanceof Error ? err.message : String(err);
                  diffLines = [`(无法生成编辑 Diff 预览: ${msg})`];
                }
              } else {
                diffLines = await buildEditDiffPreview(
                  rootDir,
                  targetPath,
                  target,
                  replacement,
                  replaceAll
                );
              }
            }

            const approved = await approval.requestApproval(
              {
                toolName,
                targetScope: targetPath,
                summary: `局部编辑文件 '${targetPath}'`,
                argsHash,
                diffLines
              },
              signal
            );

            if (!approved || signal?.aborted) {
              return {
                decision: "deny",
                reason: `审批拒绝: 未批准编辑 '${targetPath}'`
              };
            }
            return { decision: "allow" };
          }

          if (TEAM_LOCAL_APPROVAL_TOOLS.has(toolName)) {
            const isScopeApprove = toolName === "team_handle_scope_request" && args["approve"] === true;
            const targetScope =
              typeof args["task_id"] === "string" && args["task_id"].trim() !== ""
                ? args["task_id"].trim()
                : typeof args["team_id"] === "string" && args["team_id"].trim() !== ""
                  ? args["team_id"].trim()
                  : typeof args["request_id"] === "string" && args["request_id"].trim() !== ""
                    ? args["request_id"].trim()
                    : toolName;
            const approved = await approval.requestApproval(
              {
                toolName,
                targetScope,
                summary: `执行团队编排工具 '${toolName}'`,
                argsHash: computeArgsHash(toolName, args),
                kind: isScopeApprove ? "escalation" : "standard",
                requireExplicitConfirm: isScopeApprove
              },
              signal
            );
            return approved && !signal?.aborted
              ? { decision: "allow" }
              : { decision: "deny", reason: `审批拒绝: 未批准执行 '${toolName}'` };
          }

          return {
            decision: "deny",
            reason: `策略拒绝: 默认禁止执行未授权工具 '${toolName}'`
          };
        }
      });
    }
  });
}
