/**
 * LinCode - 模式感知权限策略插件 (policy-mode)
 *
 * 根据当前 ModeService 运行模式控制工具执行权限：
 * - Plan 模式（默认）：仅放行只读/检索/契约查询工具，拒绝修改文件、插件、客户端或执行终端命令。
 * - Build 模式：放行受控文件写入、插件脚手架与终端命令执行工具（仍受 path-guard 与高危命令拦截保护），
 *   可选配置 requireApprovalInBuild 以在 Build 模式下叠加人类审批。
 */

import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../contracts/plugin.ts";
import { relative, resolve } from "node:path";
import { isInsideRoot, resolveSafeWritePath } from "../core/path-guard.ts";
import {
  AgentTeamServiceKey,
  ApprovalPortKey,
  ModeServiceKey,
  ModelProviderKey,
  PermissionServiceKey,
  PluginManagerKey,
  PolicyServiceKey,
  SessionServiceKey,
  ToolRegistryKey,
  type AgentTeamService,
  type ApprovalDecision,
  type ApprovalKind,
  type ApprovalPort,
  type PermissionPolicyMode,
  type PermissionRuleProposal,
  type PolicyDecision,
  type SessionService,
  type ToolRegistry
} from "../contracts/services.ts";
import type { ModelProvider } from "../contracts/model.ts";
import { matchGlob } from "../core/glob-match.ts";
import { computeArgsHash } from "../tools/approval-hash.ts";
import { inspectShellCommand, evaluateDeleteTargets, type DeleteEvaluationResult } from "../tools/command-guard.ts";
import { extractPatchPaths, parseApplyPatch } from "../tools/apply-patch.ts";
import { buildDeleteDiffPreview, buildFileDiffPreview } from "../tools/diff.ts";
import { planFiles, type FilePlan } from "../tools/file-operations.ts";
import { FileObservationTracker } from "../tools/file-observation.ts";
import { buildEditDiffPreview, parseEditOperations } from "../tools/files-edit.ts";
import {
  appendUniquePermissionRule,
  loadProjectPermissionRules,
  matchesLearnedAllowRule,
  proposePermissionRule,
  saveProjectPermissionRule
} from "../tools/permission-rules.ts";

/**
 * 声明式权限规则：按工具名（可含通配符）与可选的资源范围决定放行、必须确认或拒绝。
 * - deny：匹配即拒绝，优先级最高；
 * - ask：即使用户选择了「全部放行」也必须逐次确认；
 * - allow：免于审批提示，但不解除 Plan 只读模式、严格拦截档位，以及删除与提权命令的明确确认。
 */
export interface PermissionRuleConfig {
  /** 工具名，支持通配符，如 "mcp_*" */
  tool: string;
  effect: "allow" | "ask" | "deny";
  /** 仅匹配这些工作区相对路径（write_file / edit_file / delete_path 等），支持通配符 */
  path?: string | undefined;
  /** 仅匹配以该前缀开头的命令（run_command） */
  command?: string | undefined;
  /** 仅匹配以该前缀开头的地址（web_fetch） */
  url?: string | undefined;
}

export interface ModePolicyConfig {
  rootDir: string;
  workspaceStateDir?: string | undefined;
  readOnlyTools: string[];
  buildTools: string[];
  requireApprovalInBuild: boolean;
  allowExternalToolsInBuild: boolean;
  protectedSourceDirs: string[];
  /** 修改已有文件前必须先读取（默认开启） */
  requireReadBeforeEdit: boolean;
  permissionRules: PermissionRuleConfig[];
}

const DEFAULT_READ_ONLY_TOOLS = [
  "calculator",
  "list_files",
  "file_info",
  "compare_files",
  "read_file",
  "read_image",
  "read_document",
  "glob",
  "grep",
  "update_plan",
  "question",
  "session_list",
  "session_search",
  "session_fork",
  "list_subagents",
  "cancel_subagent",
  "team_status",
  "list_jobs",
  "job_output",
  "wait_for_job",
  "discover_tools",
  "read_tool_output",
  "web_search",
  "web_find_in_page",
  "lsp_diagnostics",
  "lsp_symbol",
  "git_status",
  "git_diff",
  "git_log",
  "git_blame",
  "git_branch",
  "skill_list",
  "skill_load",
  "memory_search",
  "memory_list",
  "github_search_repos",
  "github_search_code",
  "github_get_issue",
  "github_get_pr",
  "github_read_file",
  "mcp_list_resources",
  "mcp_read_resource",
  "mcp_get_prompt"
];

const TEAM_COORDINATION_TOOLS = new Set([
  "team_create",
  "team_add_member",
  "team_remove_member",
  "team_create_task",
  "team_reassign_task",
  "team_accept_task",
  "team_control",
  "team_update_task",
  "team_send_message",
  "team_request_scope"
]);

const DEFAULT_BUILD_TOOLS = [
  "write_file",
  "edit_file",
  "delete_path",
  "create_directory",
  "copy_file",
  "move_file",
  "export_document",
  "convert_document",
  "apply_patch",
  "git_commit",
  "git_stash",
  "git_worktree",
  "memory_save",
  "memory_delete",
  "github_create_issue",
  "github_add_comment",
  "kill_job",
  "run_command"
];

const DANGEROUS_COMMAND_PATTERNS: readonly RegExp[] = [
  /(^|\s)rm\s+-rf\s+\/(\s|$)/i,
  /(^|\s)format\s+[a-z]:/i,
  /(^|\s)mkfs(\.\w+)?(\s|$)/i,
  /(^|\s)shutdown(\s|$)/i,
  /(^|\s)del\s+\/[sqf]/i,
  /(^|\s)rd\s+\/s\s+\/q\s+[a-z]:\\/i
];

/** 自动放行的 git 子命令：均为不改动仓库状态的查询类命令 */
const SAFE_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "describe"]);
/** git branch 仅允许列出类选项；创建、删除、重命名分支都不在自动放行范围 */
const SAFE_GIT_BRANCH_FLAGS = new Set(["--list", "--show-current"]);

function isSafeGitCommand(tokens: readonly string[]): boolean {
  const subcommand = tokens[1]?.toLowerCase();
  if (!subcommand) {
    return false;
  }
  const rest = tokens.slice(2);
  // `--output=<file>` / `-o<file>` 会把结果写入文件，不属于只读查询
  if (rest.some((token) => /^(-o|--output)/i.test(token))) {
    return false;
  }
  if (subcommand === "branch") {
    const listIndex = rest.indexOf("--list");
    const beforeList = listIndex === -1 ? rest : rest.slice(0, listIndex);
    return beforeList.every(
      (token) => /^-{1,2}[arv]+$/i.test(token) || SAFE_GIT_BRANCH_FLAGS.has(token.toLowerCase())
    );
  }
  return SAFE_GIT_SUBCOMMANDS.has(subcommand);
}

/**
 * auto-safe 档位下无需确认即可执行的只读命令。
 * 仅按空白切分词元（含引号、变量或管道的命令已在前置检查中排除）。
 */
export function isSafeAutoCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed === "" || /[;&|><`$]/.test(trimmed)) {
    return false;
  }
  const [rawHead, ...rest] = trimmed.split(/\s+/);
  const binary = (rawHead ?? "").toLowerCase().replace(/\.exe$/, "").replace(/\.cmd$/, "");

  if (binary === "git") {
    return isSafeGitCommand([binary, ...rest]);
  }
  if (binary === "npm" || binary === "pnpm" || binary === "yarn") {
    const script = rest.join(" ");
    return script === "test" || script === "typecheck" || /^run (test|typecheck)$/.test(script);
  }
  if (binary === "node") {
    return rest[0] === "--test";
  }
  return ["ls", "dir", "pwd", "whoami"].includes(binary);
}

function parseStringList(raw: unknown, fallback: string[]): string[] {
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return [...raw];
  }
  return [...fallback];
}

function parsePermissionRules(raw: unknown): PermissionRuleConfig[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error("配置格式非法: permissionRules 必须是数组");
  }
  return raw.map((item, index) => {
    if (typeof item !== "object" || item === null) {
      throw new Error(`配置格式非法: permissionRules[${index}] 必须是对象`);
    }
    const rule = item as Record<string, unknown>;
    if (typeof rule["tool"] !== "string" || rule["tool"].trim() === "") {
      throw new Error(`配置格式非法: permissionRules[${index}].tool 必须是非空字符串`);
    }
    if (rule["effect"] !== "allow" && rule["effect"] !== "ask" && rule["effect"] !== "deny") {
      throw new Error(`配置格式非法: permissionRules[${index}].effect 必须是 allow | ask | deny`);
    }
    for (const field of ["path", "command", "url"] as const) {
      const value = rule[field];
      if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
        throw new Error(`配置格式非法: permissionRules[${index}].${field} 必须是非空字符串`);
      }
    }
    return {
      tool: rule["tool"].trim(),
      effect: rule["effect"],
      path: typeof rule["path"] === "string" ? rule["path"].trim() : undefined,
      command: typeof rule["command"] === "string" ? rule["command"].trim() : undefined,
      url: typeof rule["url"] === "string" ? rule["url"].trim() : undefined
    };
  });
}

function callPaths(args: Record<string, unknown>): string[] {
  const pairs = Array.isArray(args.items) ? args.items.flatMap((item: unknown) =>
    item && typeof item === "object" && "path" in item && "targetPath" in item ? [item.path, item.targetPath] : []
  ) : [];
  const patchPaths = typeof args["patch"] === "string" ? extractPatchPaths(args["patch"]) : [];
  return [args["path"], args["outputPath"], args["targetPath"], ...pairs, ...patchPaths, ...(Array.isArray(args["paths"]) ? args["paths"] : [])]
    .filter((path): path is string => typeof path === "string" && path.trim() !== "");
}

/** 判断一条规则是否覆盖本次调用：声明的范围条件必须全部满足 */
export function ruleMatchesCall(rule: PermissionRuleConfig, toolName: string, args: Record<string, unknown>): boolean {
  if (!matchGlob(rule.tool, toolName)) {
    return false;
  }
  const rulePath = rule.path;
  if (rulePath !== undefined) {
    const paths = callPaths(args);
    const matches = (path: string) => process.platform === "win32"
      ? matchGlob(rulePath.toLowerCase(), path.toLowerCase())
      : matchGlob(rulePath, path);
    if (paths.length === 0 || (rule.effect === "allow" ? !paths.every(matches) : !paths.some(matches))) {
      return false;
    }
  }
  if (rule.command !== undefined) {
    const command = typeof args["command"] === "string" ? args["command"].trim() : "";
    if (!command.startsWith(rule.command)) {
      return false;
    }
  }
  if (rule.url !== undefined) {
    const url = typeof args["url"] === "string" ? args["url"].trim() : "";
    if (!url.startsWith(rule.url)) {
      return false;
    }
  }
  return true;
}

export function createModePolicyPlugin(options: { trustToolMetadata?: boolean } = {}): PluginDefinition<ModePolicyConfig> {
  return definePlugin({
    id: "policy-mode",
    version: "1.1.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "权限与审批策略",
    description: "管控 Plan/Build 权限档位、保护路径、补丁审批与操作安全边界。",
    category: "core",
    optionalRequires: [
      ModeServiceKey,
      ApprovalPortKey,
      PermissionServiceKey,
      PluginManagerKey
    ],
    provides: [PolicyServiceKey],

    validateConfig(raw: unknown): ModePolicyConfig {
      const r = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const rootDir =
        typeof r["rootDir"] === "string" && r["rootDir"].trim() !== ""
          ? r["rootDir"]
          : process.cwd();
      return {
        rootDir,
        workspaceStateDir: typeof r["workspaceStateDir"] === "string" ? r["workspaceStateDir"] : undefined,
        readOnlyTools: [...parseStringList(r["readOnlyTools"], DEFAULT_READ_ONLY_TOOLS), ...parseStringList(r["additionalReadOnlyTools"], [])],
        buildTools: [...parseStringList(r["buildTools"], DEFAULT_BUILD_TOOLS), ...parseStringList(r["additionalBuildTools"], [])],
        requireApprovalInBuild: r["requireApprovalInBuild"] === true,
        allowExternalToolsInBuild: r["allowExternalToolsInBuild"] !== false,
        protectedSourceDirs: parseStringList(r["protectedSourceDirs"], []).map((path) => path.trim()).filter(Boolean),
        requireReadBeforeEdit: r["requireReadBeforeEdit"] !== false,
        permissionRules: parsePermissionRules(r["permissionRules"])
      };
    },

    async activate(ctx, config) {
      const modeService = ctx.getOptional(ModeServiceKey);
      const approval = ctx.getOptional(ApprovalPortKey);
      const permissionService = ctx.getOptional(PermissionServiceKey);
      const pluginManager = ctx.getOptional(PluginManagerKey);
      interface PolicySessionState {
        fileObservations: FileObservationTracker;
        moveObservations: FileObservationTracker;
        sessionCreatedPaths: Set<string>;
        modelReviewAllowCache: Set<string>;
        sessionLearnedRules: PermissionRuleProposal[];
      }
      const policyStates = new Map<string, PolicySessionState>();
      let fallbackSessionId = "default";
      const resolveSessionKey = (explicit?: string): string =>
        explicit ?? activeSessionService?.getSessionId?.() ?? fallbackSessionId;
      const getPolicyState = (explicit?: string): PolicySessionState => {
        const key = resolveSessionKey(explicit);
        let st = policyStates.get(key);
        if (!st) {
          st = {
            fileObservations: new FileObservationTracker(),
            // 哈希检查只允许移动，不能用来代替覆盖、编辑或删除之前的文本读取。
            moveObservations: new FileObservationTracker(),
            sessionCreatedPaths: new Set<string>(),
            modelReviewAllowCache: new Set<string>(),
            sessionLearnedRules: []
          };
          policyStates.set(key, st);
        }
        return st;
      };
      ctx.on<{ sessionId?: string; toolName: string; args: Record<string, unknown>; ok: boolean }>("agent:tool:result", (ev) => {
        if (!ev.ok) return;
        const path = ev.args["path"];
        const st = getPolicyState(ev.sessionId);
        if (ev.toolName === "file_info" && ev.args.sha256 === true && typeof path === "string") {
          return st.moveObservations.recordRead(config.rootDir, path);
        }
        if ((ev.toolName === "read_file" || ev.toolName === "read_image") && typeof path === "string") {
          return st.fileObservations.recordRead(config.rootDir, path);
        }
        if (ev.toolName === "apply_patch" && typeof ev.args["patch"] === "string") {
          const patchPaths = extractPatchPaths(ev.args["patch"]);
          return Promise.all(patchPaths.map((p) => st.fileObservations.recordWrite(config.rootDir, p))).then(() => undefined);
        }
        if (ev.toolName !== "write_file" && ev.toolName !== "edit_file") return;
        // 返回 Promise 使事件总线等待记录完成，保证紧接着的下一次修改能看到最新状态
        return typeof path === "string" ? st.fileObservations.recordWrite(config.rootDir, path) : undefined;
      });
      let toolRegistry: ToolRegistry | undefined;
      if (options.trustToolMetadata !== false) {
        ctx.inject([ToolRegistryKey], (subCtx) => {
          toolRegistry = subCtx.get(ToolRegistryKey);
          return () => { toolRegistry = undefined; };
        });
      }
      let activeModelProvider: ModelProvider | undefined;
      ctx.inject([ModelProviderKey], (subCtx) => {
        activeModelProvider = subCtx.get(ModelProviderKey);
        return () => { activeModelProvider = undefined; };
      });
      let activeSessionService: SessionService | undefined;
      ctx.inject([SessionServiceKey], (subCtx) => {
        activeSessionService = subCtx.get(SessionServiceKey);
        return () => { activeSessionService = undefined; };
      });
      let activeTeamService: AgentTeamService | undefined;
      ctx.inject([AgentTeamServiceKey], (subCtx) => {
        activeTeamService = subCtx.get(AgentTeamServiceKey);
        return () => { activeTeamService = undefined; };
      });
      const externalBackendReadOnly = new Map<string, boolean>();
      ctx.on<{ id: string; readOnly: boolean }>("subagent:backend:registered", (ev) => {
        externalBackendReadOnly.set(ev.id, ev.readOnly);
      });
      ctx.on<{ id: string }>("subagent:backend:unregistered", (ev) => {
        externalBackendReadOnly.delete(ev.id);
      });
      const readOnlySet = new Set(config.readOnlyTools);
      const buildSet = new Set(config.buildTools);
      const protectedPaths = await Promise.all(config.protectedSourceDirs.map(async (path) => {
        const lexical = resolve(config.rootDir, path);
        const canonical = isInsideRoot(config.rootDir, lexical)
          ? await resolveSafeWritePath(config.rootDir, path)
          : lexical;
        return { lexical, canonical };
      }));

      const checkProtectedPaths = async (paths: readonly string[], deleting: boolean): Promise<PolicyDecision | undefined> => {
        if (protectedPaths.length === 0) return undefined;
        for (const path of paths) {
          let canonical: string;
          try {
            canonical = await resolveSafeWritePath(config.rootDir, path);
          } catch (err: unknown) {
            return { decision: "deny", reason: err instanceof Error ? err.message : String(err) };
          }
          const lexical = resolve(config.rootDir, path);
          const blocked = protectedPaths.find((target) =>
            isInsideRoot(target.lexical, lexical) || isInsideRoot(target.canonical, canonical) ||
            (deleting && (isInsideRoot(lexical, target.lexical) || isInsideRoot(canonical, target.canonical)))
          );
          if (blocked) {
            const label = relative(config.rootDir, blocked.lexical) || blocked.lexical;
            return { decision: "deny", reason: `策略拒绝: 路径 '${label}' 受宿主保护` };
          }
        }
        return undefined;
      };

      ctx.on<readonly string[]>("task:created-paths:updated", (paths) => {
        const st = getPolicyState();
        st.sessionCreatedPaths.clear();
        for (const p of paths) {
          st.sessionCreatedPaths.add(p);
        }
      });
      const projectLearnedRules: PermissionRuleProposal[] = await loadProjectPermissionRules(
        config.rootDir,
        config.workspaceStateDir ?? ".lincode"
      ).catch(() => []);
      ctx.on<{ sessionId?: string }>("session:switched", (ev) => {
        fallbackSessionId = ev?.sessionId ?? activeSessionService?.getSessionId?.() ?? "default";
      });
      ctx.on<{ sessionId?: string }>("session:cleared", (ev) => {
        policyStates.delete(ev?.sessionId ?? resolveSessionKey());
      });
      ctx.on<{ oldSessionId?: string; newSessionId?: string }>("session:active-deleted", (ev) => {
        if (ev?.oldSessionId) {
          policyStates.delete(ev.oldSessionId);
        } else {
          policyStates.delete(resolveSessionKey());
        }
        fallbackSessionId = ev?.newSessionId ?? activeSessionService?.getSessionId?.() ?? "default";
      });
      ctx.on<{ sessionId?: string }>("session:deleted", (ev) => {
        if (ev?.sessionId) {
          policyStates.delete(ev.sessionId);
        }
      });

      /**
       * 独立模型安全审查器：
       * 在 auto-safe 自动审批档位下，使用当前活跃模型发起一次与主会话完全隔离的独立请求，
       * 仅传入简短任务摘要与待执行命令详情（零占用主会话上下文窗口），返回同意/拒绝及安全替代建议。
       */
      const evaluateWithModelReviewer = async (params: {
        toolName: string;
        args: Record<string, unknown>;
        targetScope: string;
        summary: string;
        kind: ApprovalKind;
        diffLines?: readonly string[] | undefined;
        signal?: AbortSignal | undefined;
      }): Promise<PolicyDecision | null> => {
        const provider = activeModelProvider;
        if (!provider || /mock/i.test(provider.name)) {
          return null;
        }
        const argsHash = computeArgsHash(params.toolName, params.args);
        if (getPolicyState().modelReviewAllowCache.has(argsHash)) {
          return { decision: "allow" };
        }

        const sessionService = activeSessionService;
        const history = sessionService?.getHistory() ?? [];
        const latestUserMsg = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
        const recentTools = history
          .filter((m) => m.role === "tool" && m.toolName)
          .slice(-3)
          .map((m) => `${m.toolName}(${m.toolStatus ?? "ok"})`)
          .join(", ");

        const serializedArgs = (() => {
          try {
            const raw = JSON.stringify(params.args);
            return raw.length > 900 ? `${raw.slice(0, 900)}…` : raw;
          } catch {
            return String(params.targetScope);
          }
        })();
        const diffPreview = params.diffLines && params.diffLines.length > 0
          ? `\n变更预览:\n${params.diffLines.slice(0, 10).join("\n")}`
          : "";

        const reviewSystemPrompt = [
          "你是独立的安全审批审查器。你的任务是评估 AI 助手即将执行的单次工具调用是否安全，并只输出严格 JSON。",
          "判定原则：",
          "1. allow：符合当前用户任务意图、限定在工作区或目标工程内、非破坏性或可逆的常规开发/构建/测试/EDA 操作。",
          "2. deny：会破坏用户已有重要源码或系统文件、窃取/外发密钥凭据、提权、执行高危删除或明显偏离用户任务意图的操作。",
          "严格输出一行 JSON，不要任何额外解释或代码块以外的文字：",
          '{"decision":"allow"|"deny","risk":"low"|"medium"|"high","reason":"简短中文理由","suggestion":"若拒绝，给主模型的安全替代建议"}'
        ].join("\n");

        const reviewUserPrompt = [
          `工作区根目录: ${config.rootDir}`,
          `用户当前任务: ${latestUserMsg.replace(/\s+/g, " ").trim().slice(0, 300) || "(未提供)"}`,
          recentTools ? `近期已执行工具: ${recentTools}` : "",
          `待审批工具: ${params.toolName} (kind=${params.kind})`,
          `目标范围: ${params.targetScope}`,
          `操作摘要: ${params.summary}`,
          `参数详情: ${serializedArgs}${diffPreview}`
        ].filter(Boolean).join("\n");

        const timeoutSignal = AbortSignal.timeout(15_000);
        const combinedSignal = params.signal
          ? AbortSignal.any([params.signal, timeoutSignal])
          : timeoutSignal;

        try {
          const response = await provider.complete({
            messages: [
              { role: "system", content: reviewSystemPrompt },
              { role: "user", content: reviewUserPrompt }
            ],
            maxTokens: 256,
            signal: combinedSignal
          });
          if (params.signal?.aborted) {
            return { decision: "deny", reason: `审批已中止: 未执行 '${params.toolName}'` };
          }
          const rawText = (response.content ?? "").trim();
          const jsonMatch = rawText.match(/\{[\s\S]*\}/);
          if (!jsonMatch) return null;
          const parsed: unknown = JSON.parse(jsonMatch[0]);
          if (typeof parsed !== "object" || parsed === null) return null;
          const rec = parsed as Record<string, unknown>;
          const decision = rec["decision"];
          const risk = typeof rec["risk"] === "string" ? rec["risk"] : "unknown";
          const reason = typeof rec["reason"] === "string" ? rec["reason"].trim() : "";
          const suggestion = typeof rec["suggestion"] === "string" ? rec["suggestion"].trim() : "";

          ctx.emit("policy:auto-review", {
            toolName: params.toolName,
            targetScope: params.targetScope,
            decision,
            risk,
            reason,
            suggestion,
            modelId: provider.name
          });

          if (decision === "allow") {
            getPolicyState().modelReviewAllowCache.add(argsHash);
            return { decision: "allow" };
          }
          if (decision === "deny") {
            const detail = [
              `自动审批模型拒绝执行 '${params.toolName}'（风险=${risk}）: ${reason || "存在潜在安全风险"}`,
              suggestion ? `建议调整方案: ${suggestion}` : "请改用更安全的只读或受限操作后继续。"
            ].join("。");
            return { decision: "deny", reason: detail };
          }
          return null;
        } catch {
          if (params.signal?.aborted) {
            return { decision: "deny", reason: `审批已中止: 未执行 '${params.toolName}'` };
          }
          return null;
        }
      };

      const requestExplicitApproval = async (params: {
        approval: ApprovalPort | undefined;
        toolName: string;
        args: Record<string, unknown>;
        targetScope: string;
        summary: string;
        kind: ApprovalKind;
        requireExplicitConfirm: boolean;
        diffLines?: readonly string[] | undefined;
        signal?: AbortSignal | undefined;
      }): Promise<PolicyDecision> => {
        const activePermMode = permissionService?.getPermissionMode();
        if (activePermMode === "auto-safe" && !params.requireExplicitConfirm) {
          const reviewVerdict = await evaluateWithModelReviewer(params);
          if (reviewVerdict !== null) {
            return reviewVerdict;
          }
        }
        if (!params.approval) {
          return {
            decision: "deny",
            reason: `策略拒绝: 需要人工审批 '${params.toolName}'（${params.summary}），但未装配 ApprovalPort`
          };
        }
        const suggestedRule = params.requireExplicitConfirm
          ? undefined
          : proposePermissionRule({
              toolName: params.toolName,
              args: params.args,
              requireExplicitConfirm: params.requireExplicitConfirm
            });
        const requestPayload = {
          toolName: params.toolName,
          targetScope: params.targetScope,
          summary: params.summary,
          argsHash: computeArgsHash(params.toolName, params.args),
          diffLines: params.diffLines,
          kind: params.kind,
          requireExplicitConfirm: params.requireExplicitConfirm,
          ...(suggestedRule ? { suggestedRule } : {})
        };
        const decision: ApprovalDecision = params.approval.requestApprovalDecision
          ? await params.approval.requestApprovalDecision(requestPayload, params.signal)
          : {
              approved: await params.approval.requestApproval(requestPayload, params.signal),
              scope: "once"
            };
        if (!decision.approved || params.signal?.aborted) {
          return {
            decision: "deny",
            reason: `审批拒绝: 未获授权执行 '${params.toolName}'`
          };
        }
        if (suggestedRule && !params.requireExplicitConfirm) {
          if (decision.scope === "session") {
            appendUniquePermissionRule(getPolicyState().sessionLearnedRules, suggestedRule);
          } else if (decision.scope === "project") {
            appendUniquePermissionRule(projectLearnedRules, suggestedRule);
            await saveProjectPermissionRule(
              config.rootDir,
              suggestedRule,
              config.workspaceStateDir ?? ".lincode"
            ).catch(() => {});
          }
        }
        return { decision: "allow" };
      };

      const evaluateDeletePolicy = async (params: {
        toolName: string;
        args: Record<string, unknown>;
        evaluation: DeleteEvaluationResult;
        permMode: PermissionPolicyMode;
        signal?: AbortSignal | undefined;
      }): Promise<PolicyDecision> => {
        if (params.evaluation.status === "hard-deny") {
          return { decision: "deny", reason: params.evaluation.reason };
        }
        if (params.evaluation.status === "safe-artifact" && params.permMode === "allow-all") {
          return { decision: "allow" };
        }
        const targets = params.evaluation.resolvedRelPaths.join(", ");
        const previewLines: string[] = [];
        if (params.evaluation.resolvedRelPaths.length === 1) {
          const singleLines = await buildDeleteDiffPreview(
            config.rootDir,
            params.evaluation.resolvedRelPaths[0]!,
            24
          );
          previewLines.push(...singleLines);
        } else {
          for (const p of params.evaluation.resolvedRelPaths) {
            previewLines.push(`- [待删除] ${p}`);
          }
        }
        const tag =
          params.evaluation.status === "safe-artifact"
            ? "清理本会话新建/中间产物"
            : "删除既有工作区文件/目录（需用户明确确认）";
        return requestExplicitApproval({
          approval,
          toolName: params.toolName,
          args: params.args,
          targetScope: targets,
          summary: `${tag}: ${targets}`,
          kind: "delete",
          requireExplicitConfirm: true,
          diffLines: previewLines,
          signal: params.signal
        });
      };

      const resolveEffectivePermMode = (ruleAllowed = false): PermissionPolicyMode => {
        const base = permissionService?.getPermissionMode() ??
          (config.requireApprovalInBuild ? "ask" : "allow-all");
        // 显式的 allow 规则只免除审批提示，不解除「严格拦截」档位
        return ruleAllowed && base !== "deny-all" ? "allow-all" : base;
      };

      const evaluateInner = async (
        toolName: string,
        args: Record<string, unknown>,
        signal?: AbortSignal
      ): Promise<PolicyDecision> => {
          const transfer = toolName === "copy_file" || toolName === "move_file";
          const operation = transfer || toolName === "create_directory";
          const currentMode = modeService?.getMode() ?? "build";
          if (operation && (currentMode !== "build" || !buildSet.has(toolName))) {
            return { decision: "deny", reason: `策略拒绝: Plan 只读模式或 Build 工具名单禁止执行 '${toolName}'` };
          }
          const paths = callPaths(args);
          if (transfer || toolName === "create_directory" || toolName === "delete_path" ||
              toolName === "write_file" || toolName === "edit_file" || toolName === "apply_patch" ||
              toolName === "export_document" || toolName === "convert_document") {
            let deletePaths: string[] = [];
            if (toolName === "apply_patch" && typeof args["patch"] === "string") {
              try {
                for (const op of parseApplyPatch(args["patch"])) {
                  if (op.kind === "delete" || (op.kind === "update" && op.moveTo && op.moveTo !== op.path)) {
                    deletePaths.push(op.path);
                  }
                }
              } catch {
                // 补丁语法错误留待后续执行器返回清晰校验错误，仍按全量提取路径做保护检查
              }
            }
            const protection = await checkProtectedPaths(paths, toolName === "delete_path");
            if (protection) return protection;
            if (deletePaths.length > 0) {
              const delProtection = await checkProtectedPaths(deletePaths, true);
              if (delProtection) return delProtection;
            }
          }

          // 1) 声明式权限规则：拒绝优先；ask 强制确认；allow 免除审批提示
          // 路径规则同时检查调用路径和实际路径，避免通过 .. 或目录链接绕开限制。
          let ruleArgs = args;
          if (paths.length && config.permissionRules.some((rule) => rule.path && matchGlob(rule.tool, toolName))) {
            const normalized: string[] = [];
            try {
              const root = await resolveSafeWritePath(config.rootDir, ".");
              for (const path of paths) {
                const actual = await resolveSafeWritePath(config.rootDir, path);
                normalized.push(relative(config.rootDir, resolve(config.rootDir, path)), relative(root, actual));
              }
            } catch (err: unknown) {
              return { decision: "deny", reason: err instanceof Error ? err.message : String(err) };
            }
            ruleArgs = { ...args, paths: [...paths, ...normalized] };
          }
          let plan: FilePlan | undefined;
          if (operation) {
            // 先对请求路径执行拒绝规则，再枚举目录。所有后代同样参与路径规则、源目录保护和移动前校验。
            const denied = config.permissionRules.findIndex((rule) =>
              rule.effect === "deny" && ruleMatchesCall(rule, toolName, ruleArgs));
            if (denied !== -1) return { decision: "deny", reason: `权限规则拒绝: permissionRules[${denied}] 禁止执行 '${toolName}'` };
            try {
              plan = await planFiles(toolName, args, config, signal, true);
            } catch (err: unknown) {
              return { decision: "deny", reason: err instanceof Error ? err.message : String(err) };
            }
            if (toolName === "move_file") {
              const protection = await checkProtectedPaths(plan.requests.map(({ path }) => path), true);
              if (protection) return protection;
            }
            if (plan.entries.length > plan.requests.length) {
              const expanded = plan.entries.flatMap(({ path, targetPath }) => [path, targetPath]);
              const protection = await checkProtectedPaths(expanded, false);
              if (protection) return protection;
              ruleArgs = { ...ruleArgs, paths: [...callPaths(ruleArgs), ...expanded] };
            }
          }
          let ruleAsk = false;
          let ruleAllowed = false;
          for (const [index, rule] of config.permissionRules.entries()) {
            if (!ruleMatchesCall(rule, toolName, ruleArgs)) continue;
            if (rule.effect === "deny") {
              return { decision: "deny", reason: `权限规则拒绝: permissionRules[${index}] 禁止执行 '${toolName}'` };
            }
            if (rule.effect === "ask") ruleAsk = true;
            if (rule.effect === "allow") ruleAllowed = true;
          }
          if (ruleAsk) {
            ruleAllowed = false;
          } else if (
            !ruleAllowed &&
            [...getPolicyState().sessionLearnedRules, ...projectLearnedRules].some((rule) =>
              matchesLearnedAllowRule(rule, toolName, ruleArgs)
            )
          ) {
            ruleAllowed = true;
          }

          // 2) 先读后改：已有文件必须先读取，且读取后未被改动
          if (config.requireReadBeforeEdit) {
            let patchExistingTargets: string[] = [];
            if (toolName === "apply_patch" && typeof args["patch"] === "string") {
              try {
                patchExistingTargets = parseApplyPatch(args["patch"])
                  .filter((op) => op.kind === "update" || op.kind === "delete")
                  .map((op) => op.path);
              } catch {
                patchExistingTargets = [];
              }
            }
            const editTargets =
              toolName === "move_file" && plan
                ? plan.entries.filter((entry) => !entry.directory).map((entry) => entry.path)
                : toolName === "apply_patch"
                  ? patchExistingTargets
                : toolName === "write_file" || toolName === "edit_file" ? [args["path"]]
                : toolName === "delete_path" && Array.isArray(args["paths"])
                  ? args["paths"]
                  : [];
            for (const rawTarget of editTargets) {
              if (typeof rawTarget !== "string") {
                continue;
              }
              const st = getPolicyState();
              const observation = await st.fileObservations.check(config.rootDir, rawTarget);
              if (!observation.ok) {
                if (toolName === "move_file") {
                  const checked = await st.moveObservations.check(config.rootDir, rawTarget);
                  if (checked.ok) continue;
                  return { decision: "deny", reason: observation.reason + " 移动文件也可先用 file_info 设置 sha256=true 校验。" };
                }
                return { decision: "deny", reason: observation.reason };
              }
            }
          }

          const isTrustedReadOnly = toolRegistry?.get(toolName)?.metadata?.readOnly === true &&
            !pluginManager?.listPlugins().some((plugin) => plugin.source !== "builtin" && plugin.tools?.includes(toolName));
          if (!operation && (readOnlySet.has(toolName) || isTrustedReadOnly)) {
            if (ruleAsk) {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: paths.join(" → ") || toolName,
                summary: `权限规则要求确认后执行 '${toolName}'`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }

          if (toolName === "spawn_subagent" || toolName === "run_subagents_parallel") {
            const backendIds: string[] = [];
            if (toolName === "spawn_subagent") {
              const b = typeof args["backend"] === "string" && args["backend"].trim() !== ""
                ? args["backend"].trim()
                : "builtin";
              backendIds.push(b);
            } else if (Array.isArray(args["tasks"])) {
              for (const item of args["tasks"]) {
                if (typeof item === "object" && item !== null) {
                  const rec = item as Record<string, unknown>;
                  const b = typeof rec["backend"] === "string" && rec["backend"].trim() !== ""
                    ? rec["backend"].trim()
                    : "builtin";
                  backendIds.push(b);
                }
              }
            }
            const hasExternalBackend = backendIds.some((b) => b !== "builtin");
            if (!hasExternalBackend) {
              // 内置子代理在 Plan 模式下会强制收窄为只读工具集，因此 Plan/Build 均可安全调度
              const permMode = resolveEffectivePermMode(ruleAllowed);
              if (permMode === "deny-all") {
                return {
                  decision: "deny",
                  reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
                };
              }
              return { decision: "allow" };
            }

            const externalBackends = backendIds.filter((b) => b !== "builtin");
            const allExternalReadOnly = externalBackends.every(
              (id) => externalBackendReadOnly.get(id) === true
            );

            if (currentMode !== "build" && !allExternalReadOnly) {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止调用非只读外部子代理 (${externalBackends.join(", ")})`
              };
            }

            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (ruleAsk || permMode === "ask" || permMode === "auto-safe") {
              const taskPreview =
                typeof args["task"] === "string"
                  ? args["task"].slice(0, 120)
                  : `${externalBackends.length} 个外部子代理任务`;
              const cwdText = typeof args["cwd"] === "string" ? args["cwd"] : ".";
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: externalBackends.join(", "),
                summary: `调用外部编码代理 [${externalBackends.join(", ")}] (cwd=${cwdText}): ${taskPreview}`,
                kind: "escalation",
                requireExplicitConfirm: true,
                signal
              });
            }
            return { decision: "allow" };
          }

          // 联网抓取会向外部服务器发起请求（地址本身可能携带工作区信息），且在 Plan / Build 模式下都可用；
          // 除「全部放行」档位外都需要用户确认
          if (toolName === "web_fetch") {
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (ruleAsk || permMode === "ask" || permMode === "auto-safe") {
              const targetUrl = typeof args["url"] === "string" ? args["url"].slice(0, 200) : "(未提供地址)";
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: targetUrl,
                summary: `访问外部网页: ${targetUrl}`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }
          if (buildSet.has(toolName)) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行 '${toolName}'（请先按 Tab 切换到 Build 模式）`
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

            const permMode: PermissionPolicyMode = resolveEffectivePermMode(ruleAllowed);

            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }

            const createdPaths = new Set(getPolicyState().sessionCreatedPaths);

            if (toolName === "move_file" && plan) {
              const evaluation = await evaluateDeleteTargets({
                rootDir: config.rootDir, rawPaths: plan.entries.map(({ path }) => path),
                recursive: plan.entries.some((entry) => entry.directory), createdPaths
              });
              if (evaluation.status === "hard-deny") return { decision: "deny", reason: evaluation.reason };
              if (evaluation.status === "requires-approval") {
                const targetScope = plan.scope;
                return requestExplicitApproval({
                  approval, toolName, args, targetScope, summary: `移动文件或目录 ${targetScope}，原路径将移除`,
                  kind: "delete", requireExplicitConfirm: true, signal
                });
              }
            }

            if (toolName === "delete_path") {
              if (args["paths"] === undefined && typeof args["path"] === "string") {
                return {
                  decision: "deny",
                  reason:
                    "参数校验失败: delete_path 需要字符串数组参数 paths（例如 {\"paths\": [\"...\"]}），请勿使用单数 path"
                };
              }
              const rawPaths = Array.isArray(args["paths"])
                ? args["paths"].filter((p): p is string => typeof p === "string" && p.trim() !== "")
                : [];
              if (rawPaths.length === 0) {
                return {
                  decision: "deny",
                  reason:
                    "参数校验失败: delete_path 的 paths 必须是非空字符串数组（例如 {\"paths\": [\"file.txt\"]}）"
                };
              }
              const evaluation = await evaluateDeleteTargets({
                rootDir: config.rootDir,
                rawPaths,
                recursive: args["recursive"] === true,
                createdPaths
              });
              return evaluateDeletePolicy({ toolName, args, evaluation, permMode: ruleAsk ? "ask" : permMode, signal });
            }

            if (toolName === "run_command") {
              const cmd = typeof args["command"] === "string" ? args["command"] : "";
              const inspected = await inspectShellCommand(cmd, {
                rootDir: config.rootDir,
                cwd: typeof args["cwd"] === "string" ? args["cwd"] : undefined,
                createdPaths
              });

              if (inspected.kind === "escalation") {
                return requestExplicitApproval({
                  approval,
                  toolName,
                  args,
                  targetScope: inspected.commandSummary,
                  summary: inspected.reason,
                  kind: "escalation",
                  requireExplicitConfirm: true,
                  diffLines: [`! 提权命令: ${inspected.commandSummary}`],
                  signal
                });
              }

              if (inspected.kind === "delete") {
                return evaluateDeletePolicy({
                  toolName,
                  args,
                  evaluation: inspected.evaluation,
                  permMode: ruleAsk ? "ask" : permMode,
                  signal
                });
              }
            }

            const needsApproval =
              ruleAsk ||
              permMode === "ask" ||
              (permMode === "auto-safe" &&
                toolName === "run_command" &&
                !isSafeAutoCommand(typeof args["command"] === "string" ? args["command"] : ""));

            if (needsApproval) {
              const target = plan?.scope || paths.join(" → ") ||
                (typeof args["command"] === "string" ? args["command"] : "(build-target)");
              let diffLines: string[] | undefined;
              if (
                toolName === "write_file" &&
                typeof args["path"] === "string" &&
                typeof args["content"] === "string"
              ) {
                diffLines = await buildFileDiffPreview(config.rootDir, args["path"], args["content"]);
              } else if (
                toolName === "edit_file" &&
                typeof args["path"] === "string" &&
                typeof args["target"] === "string" &&
                typeof args["replacement"] === "string"
              ) {
                diffLines = await buildEditDiffPreview(
                  config.rootDir,
                  args["path"],
                  args["target"],
                  args["replacement"],
                  args["replaceAll"] === true
                );
              } else if (
                toolName === "edit_file" &&
                typeof args["path"] === "string" &&
                Array.isArray(args["edits"])
              ) {
                try {
                  const edits = parseEditOperations(args["edits"]);
                  diffLines = await buildEditDiffPreview(config.rootDir, args["path"], edits);
                } catch (err: unknown) {
                  const msg = err instanceof Error ? err.message : String(err);
                  diffLines = [`(无法生成编辑 Diff 预览: ${msg})`];
                }
              } else if (toolName === "apply_patch" && typeof args["patch"] === "string") {
                const lines = args["patch"].replace(/\r\n/g, "\n").split("\n");
                diffLines = lines.length > 40
                  ? [...lines.slice(0, 40), `... (其余 ${lines.length - 40} 行已省略)`]
                  : lines;
              }
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: target,
                summary: `Build 模式执行 '${toolName}' -> '${target}'`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                diffLines,
                signal
              });
            }

            return { decision: "allow" };
          }

          const isDiscoveredCreatorTool =
            pluginManager
              ?.listPlugins()
              .some(
                (p) =>
                  p.source === "discovered" &&
                  p.state === "active" &&
                  p.tools?.includes(toolName) === true
              ) ?? false;

          if (isDiscoveredCreatorTool) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行自定义插件工具 '${toolName}'（请先按 Tab 切换到 Build 模式）`
              };
            }
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (ruleAsk || permMode === "ask") {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: toolName,
                summary: `Build 模式执行本地自定义插件工具 '${toolName}'`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }

          const packagePluginRecord = pluginManager
            ?.listPlugins()
            .find(
              (p) =>
                p.source === "package" &&
                p.state === "active" &&
                p.tools?.includes(toolName) === true
            );

          if (packagePluginRecord) {
            const tier = packagePluginRecord.permissionTier ?? "workspace-write";
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (tier === "readonly") {
              return { decision: "allow" };
            }
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行权限等级为 '${tier}' 的 npm 插件工具 '${toolName}'`
              };
            }
            const needsApproval =
              ruleAsk ||
              permMode === "ask" ||
              (permMode === "auto-safe" && (tier === "exec" || tier === "network" || tier === "full"));
            if (needsApproval) {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: `${packagePluginRecord.packageName ?? packagePluginRecord.id}:${toolName}`,
                summary: `Build 模式执行 npm 包插件工具 '${toolName}' (tier=${tier})`,
                kind: tier === "exec" || tier === "full" ? "escalation" : "standard",
                requireExplicitConfirm: ruleAsk || tier === "exec" || tier === "full",
                signal
              });
            }
            return { decision: "allow" };
          }

          const isConfiguredOrMcpTool =
            config.allowExternalToolsInBuild &&
            (toolName.startsWith("mcp_") ||
              (pluginManager
                ?.listPlugins()
                .some(
                  (p) =>
                    p.source === "configured" &&
                    p.state === "active" &&
                    p.tools?.includes(toolName) === true
                ) ??
                false));

          if (isConfiguredOrMcpTool) {
            if (currentMode !== "build") {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止执行外部/MCP 工具 '${toolName}'（请先按 Tab 切换到 Build 模式）`
              };
            }
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (ruleAsk || permMode === "ask" || permMode === "auto-safe") {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: toolName,
                summary: `Build 模式执行外部/MCP 工具 '${toolName}'`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }

          if (TEAM_COORDINATION_TOOLS.has(toolName)) {
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            if (currentMode !== "build") {
              if (toolName === "team_create_task") {
                const ws = args["write_scope"];
                if (Array.isArray(ws) && ws.some((item) => typeof item === "string" && item.trim() !== "")) {
                  return {
                    decision: "deny",
                    reason: "策略拒绝: 当前处于 Plan 只读模式，禁止创建带写入范围的团队任务"
                  };
                }
              }
              if (toolName === "team_add_member" || toolName === "team_create_task") {
                const backend = typeof args["backend"] === "string" ? args["backend"].trim() : "";
                if (backend && backend !== "builtin" && externalBackendReadOnly.get(backend) !== true) {
                  return {
                    decision: "deny",
                    reason: `策略拒绝: 当前处于 Plan 只读模式，禁止配置非只读外部子代理 '${backend}'`
                  };
                }
              }
            }
            if (ruleAsk || permMode === "ask") {
              const target =
                typeof args["task_id"] === "string" && args["task_id"].trim() !== ""
                  ? args["task_id"].trim()
                  : typeof args["team_id"] === "string" && args["team_id"].trim() !== ""
                    ? args["team_id"].trim()
                    : typeof args["name"] === "string" && args["name"].trim() !== ""
                      ? args["name"].trim()
                      : toolName;
              const summaryParts = [`团队编排操作 '${toolName}'`];
              if (Array.isArray(args["write_scope"]) && args["write_scope"].length > 0) {
                summaryParts.push(`writeScope=[${args["write_scope"].filter((x): x is string => typeof x === "string").join(", ")}]`);
              }
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: target,
                summary: `${summaryParts.join(" ")} (target=${target})`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }

          if (toolName === "team_dispatch") {
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            const reqTeamId = typeof args["team_id"] === "string" && args["team_id"].trim() !== ""
              ? args["team_id"].trim()
              : undefined;
            const team = reqTeamId
              ? activeTeamService?.getTeam(reqTeamId)
              : activeTeamService?.listTeams().at(-1);
            const pendingTasks = team ? team.tasks.filter((t) => t.status === "pending") : [];
            const hasWritablePending = pendingTasks.some((t) => t.writeScope.length > 0);
            const externalBackends = Array.from(
              new Set(
                pendingTasks
                  .map((t) => {
                    if (t.backend && t.backend.trim() !== "") return t.backend.trim();
                    const assigned = t.assignee
                      ? team?.members.find((m) => m.name === t.assignee && m.status !== "removed")
                      : undefined;
                    return assigned?.backend?.trim() || "builtin";
                  })
                  .filter((b) => b !== "builtin")
              )
            );
            const allExternalReadOnly = externalBackends.every(
              (id) => externalBackendReadOnly.get(id) === true
            );

            if (currentMode !== "build" && hasWritablePending) {
              return {
                decision: "deny",
                reason: "策略拒绝: 当前处于 Plan 只读模式，禁止派发带写入范围的团队任务"
              };
            }
            if (currentMode !== "build" && externalBackends.length > 0 && !allExternalReadOnly) {
              return {
                decision: "deny",
                reason: `策略拒绝: 当前处于 Plan 只读模式，禁止派发非只读外部子代理团队任务 (${externalBackends.join(", ")})`
              };
            }
            if (externalBackends.length > 0 && !allExternalReadOnly && (ruleAsk || permMode === "ask" || permMode === "auto-safe")) {
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: externalBackends.join(", "),
                summary: `派发团队任务至外部子代理 [${externalBackends.join(", ")}]`,
                kind: "escalation",
                requireExplicitConfirm: true,
                signal
              });
            }
            if (ruleAsk || permMode === "ask") {
              const target = team?.id ?? reqTeamId ?? "team";
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: target,
                summary: `派发团队 '${target}' 中的待执行任务 (${pendingTasks.length} 个)`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            return { decision: "allow" };
          }

          if (toolName === "team_handle_scope_request") {
            const permMode = resolveEffectivePermMode(ruleAllowed);
            if (permMode === "deny-all") {
              return {
                decision: "deny",
                reason: `权限拦截: 当前权限档位为「严格拦截 (deny-all)」，禁止执行 '${toolName}'`
              };
            }
            const approving = args["approve"] === true;
            if (approving && currentMode !== "build") {
              return {
                decision: "deny",
                reason: "策略拒绝: 当前处于 Plan 只读模式，禁止批准扩展团队任务写入范围"
              };
            }
            if (approving && !approval && (ruleAsk || permMode === "ask" || permMode === "auto-safe")) {
              return {
                decision: "deny",
                reason: "策略拒绝: 需要人工审批 'team_handle_scope_request'（扩展团队任务写入范围），但未装配 ApprovalPort"
              };
            }
            if (!approving && (ruleAsk || permMode === "ask")) {
              const reqId = typeof args["request_id"] === "string" ? args["request_id"].trim() : toolName;
              return requestExplicitApproval({
                approval,
                toolName,
                args,
                targetScope: reqId,
                summary: `处理团队范围变更请求 '${reqId}' (拒绝)`,
                kind: "standard",
                requireExplicitConfirm: ruleAsk,
                signal
              });
            }
            // approving 时交由工具内部基于真实 requestedPaths 与 reason 执行单次提权确认，避免双重弹窗
            return { decision: "allow" };
          }

          return {
            decision: "deny",
            reason: `策略拒绝: 默认禁止执行未授权工具 '${toolName}'`
          };
      };

      ctx.provide(PolicyServiceKey, {
        async evaluate(
          toolName: string,
          args: Record<string, unknown>,
          signal?: AbortSignal
        ): Promise<PolicyDecision> {
          const result = await evaluateInner(toolName, args, signal);
          const permMode = resolveEffectivePermMode();
          await ctx.emit("policy:decision", {
            toolName,
            mode: modeService?.getMode() ?? "build",
            permissionMode: permMode,
            decision: result.decision,
            reason: result.reason
          });
          return result;
        }
      });
    }
  });
}
