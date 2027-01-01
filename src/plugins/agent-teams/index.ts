/**
 * LinCode 官方插件：团队编排 (agent-teams)
 *
 * 在 SubagentService 之上提供轻量 DAG 任务图、原子认领并行派发、attempt_id 防过期、
 * 写入范围隔离守卫、持久化重启恢复与有界去重消息队列。
 * 默认不自动启动团队，仅在主动调用或明确适合复杂并行任务时启用。
 */

import { randomUUID } from "node:crypto";
import { PLUGIN_API_VERSION, definePlugin, type PluginDefinition } from "../../contracts/plugin.ts";
import {
  AgentGuardRegistryKey,
  AgentTeamServiceKey,
  ApprovalPortKey,
  CommandRegistryKey,
  DialogServiceKey,
  SessionServiceKey,
  SubagentServiceKey,
  ToolRegistryKey,
  WebServerServiceKey,
  type AgentTeamService,
  type TeamMessageView,
  type TeamSnapshotView,
  type TeamTaskStatus,
  type TeamTaskView
} from "../../contracts/services.ts";
import { resolveSafeWritePath } from "../../core/path-guard.ts";
import { extractPatchPaths } from "../../tools/apply-patch.ts";
import { computeTaskDepths, normalizeScopeList, pathWithinScope, validateTaskDependencies } from "./graph.ts";
import { memberExecutionStorage, TeamScheduler } from "./scheduler.ts";
import {
  beginTaskAttempt,
  revokeTaskAttempt,
  sanitizeKey,
  TeamStore,
  transitionError,
  verifyAttemptId,
  withTeamLock
} from "./state.ts";
import {
  CAPTAIN_NAME,
  CAPTAIN_ONLY_TOOLS,
  MUTATING_TOOLS,
  TERMINAL_TASK_STATUSES,
  type AgentTeamsPluginConfig,
  type TeamScopeRequest,
  type TeamState,
  type TeamTask
} from "./types.ts";

const FILE_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "apply_patch",
  "delete_path",
  "create_directory",
  "copy_file",
  "move_file",
  "export_document",
  "convert_document"
]);

function extractTargetPaths(toolName: string, args: Readonly<Record<string, unknown>>): string[] {
  const paths: string[] = [];
  for (const key of ["path", "targetPath", "outputPath", "from", "to", "source", "destination", "dest"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      paths.push(val.trim());
    }
  }
  if (Array.isArray(args["paths"])) {
    for (const item of args["paths"]) {
      if (typeof item === "string" && item.trim() !== "") {
        paths.push(item.trim());
      }
    }
  }
  if (Array.isArray(args["items"])) {
    for (const item of args["items"]) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        for (const key of ["path", "targetPath"]) {
          const val = rec[key];
          if (typeof val === "string" && val.trim() !== "") {
            paths.push(val.trim());
          }
        }
      }
    }
  }
  if (toolName === "apply_patch" && typeof args["patch"] === "string") {
    paths.push(...extractPatchPaths(args["patch"]));
  }
  return paths;
}

function asStringArray(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((s) => s.trim())
    : [];
}

function positiveInt(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function buildSnapshotView(team: TeamState, messages: readonly {
  id: string;
  from: string;
  to: string;
  kind: "report" | "message" | "scope_request" | "system";
  content: string;
  status: "queued" | "delivered" | "read" | "rejected";
  createdAt: number;
}[]): TeamSnapshotView {
  const depths = computeTaskDepths(team.tasks);
  const tasks: TeamTaskView[] = team.tasks.map((t) => ({
    id: t.id,
    subject: t.subject,
    ...(t.description !== undefined ? { description: t.description } : {}),
    status: t.status,
    ...(t.assignee !== undefined ? { assignee: t.assignee } : {}),
    dependencies: [...t.dependencies],
    depth: depths.get(t.id) ?? 0,
    writeScope: [...t.writeScope],
    ...(t.acceptanceCriteria !== undefined ? { acceptanceCriteria: [...t.acceptanceCriteria] } : {}),
    attempt: t.attempt,
    maxRetries: t.maxRetries,
    ...(t.attemptId !== undefined ? { attemptId: t.attemptId } : {}),
    ...(t.runId !== undefined ? { runId: t.runId } : {}),
    ...(t.backend !== undefined ? { backend: t.backend } : {}),
    ...(t.output !== undefined ? { output: t.output } : {}),
    ...(t.evidence !== undefined ? { evidence: t.evidence } : {}),
    ...(t.error !== undefined ? { error: t.error } : {}),
    updatedAt: new Date(t.updatedAt).toISOString()
  }));
  const msgViews: TeamMessageView[] = messages.map((m) => ({
    id: m.id,
    from: m.from,
    to: m.to,
    kind: m.kind,
    content: m.content,
    status: m.status,
    createdAt: new Date(m.createdAt).toISOString()
  }));
  return {
    id: team.id,
    name: team.name,
    ...(team.goal !== undefined ? { goal: team.goal } : {}),
    sessionId: team.sessionId,
    status: team.status,
    members: team.members.map((m) => ({
      name: m.name,
      role: m.role,
      backend: m.backend,
      status: m.status,
      ...(m.activeTaskId !== undefined ? { activeTaskId: m.activeTaskId } : {}),
      ...(m.activeRunId !== undefined ? { activeRunId: m.activeRunId } : {})
    })),
    tasks,
    messages: msgViews,
    createdAt: new Date(team.createdAt).toISOString(),
    updatedAt: new Date(team.updatedAt).toISOString()
  };
}

export function createAgentTeamsPlugin(): PluginDefinition<AgentTeamsPluginConfig> {
  return definePlugin({
    id: "agent-teams",
    version: "1.0.0",
    apiVersion: PLUGIN_API_VERSION,
    displayName: "团队编排",
    description: "基于 SubagentService 的轻量 DAG 团队编排、并行调度与写入范围隔离。",
    category: "agent",
    categoryLabel: "智能体",
    requires: [SubagentServiceKey, ToolRegistryKey, SessionServiceKey],
    optionalRequires: [
      AgentGuardRegistryKey,
      ApprovalPortKey,
      CommandRegistryKey,
      DialogServiceKey,
      WebServerServiceKey
    ],
    provides: [AgentTeamServiceKey],

    validateConfig(raw: unknown): AgentTeamsPluginConfig {
      const r = typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
      return {
        rootDir: typeof r["rootDir"] === "string" && r["rootDir"].trim() !== "" ? r["rootDir"].trim() : process.cwd(),
        workspaceStateDir:
          typeof r["workspaceStateDir"] === "string" && r["workspaceStateDir"].trim() !== ""
            ? r["workspaceStateDir"].trim()
            : ".lincode",
        maxMembers: positiveInt(r["maxMembers"], 8),
        defaultMaxRetries: positiveInt(r["defaultMaxRetries"], 2),
        maxMessagesPerInbox: positiveInt(r["maxMessagesPerInbox"], 200),
        maxDependencySummaryChars: positiveInt(r["maxDependencySummaryChars"], 1500)
      };
    },

    async activate(ctx, config) {
      const subagents = ctx.get(SubagentServiceKey);
      const tools = ctx.get(ToolRegistryKey);
      const session = ctx.get(SessionServiceKey);
      const approval = ctx.getOptional(ApprovalPortKey);
      const guards = ctx.getOptional(AgentGuardRegistryKey);
      const store = new TeamStore({
        rootDir: config.rootDir,
        workspaceStateDir: config.workspaceStateDir,
        maxMessagesPerInbox: config.maxMessagesPerInbox
      });

      const activeSid = (override?: string): string => {
        const s = (override ?? session.getSessionId?.() ?? "default").trim();
        return s || "default";
      };

      const emitTeamUpdated = (team: TeamState): void => {
        const completedCount = team.tasks.filter((t) => t.status === "completed").length;
        void ctx.emit("team:updated", {
          sessionId: team.sessionId,
          teamId: team.id,
          status: team.status,
          taskCount: team.tasks.length,
          completedCount
        }).catch(() => undefined);
      };

      const emitTaskUpdated = (team: TeamState, task: TeamTask): void => {
        void ctx.emit("team:task:updated", {
          sessionId: team.sessionId,
          teamId: team.id,
          taskId: task.id,
          status: task.status,
          ...(task.assignee !== undefined ? { assignee: task.assignee } : {}),
          attempt: task.attempt
        }).catch(() => undefined);
      };

      const emitMessageSent = (team: TeamState, messageId: string, from: string, to: string, kind: string): void => {
        void ctx.emit("team:message:sent", {
          sessionId: team.sessionId,
          teamId: team.id,
          messageId,
          from,
          to,
          kind
        }).catch(() => undefined);
      };

      const scheduler = new TeamScheduler({
        store,
        subagents,
        config,
        hooks: {
          onTeamChanged: emitTeamUpdated,
          onTaskChanged: emitTaskUpdated,
          onMessageSent: emitMessageSent
        }
      });

      // 启动时恢复当前会话的持久化团队（未知执行状态标记为 needs_verification，绝不盲目重派写入）
      const activeRuns = new Set(
        subagents
          .listRuns()
          .filter((r) => r.status === "running" || r.status === "queued")
          .map((r) => r.runId)
      );
      await store.recoverSessionTeams(activeSid(), activeRuns);

      ctx.on<{ sessionId?: string }>("session:switched", (ev) => {
        if (ev?.sessionId) {
          void store.recoverSessionTeams(ev.sessionId, new Set()).catch(() => undefined);
        }
      });

      const requireCaptain = (): void => {
        const memberCtx = memberExecutionStorage.getStore();
        if (memberCtx) {
          throw new Error(`权限拒绝：成员 '${memberCtx.memberName}' 无权执行队长管理操作`);
        }
      };

      const teamLock = (sid: string, teamId: string): string => `team:${config.rootDir}:${sid}:${teamId}`;

      const resolveTeam = async (teamId: string | undefined, sid: string): Promise<TeamState> => {
        if (teamId && teamId.trim() !== "") {
          const found = await store.loadTeam(sid, sanitizeKey(teamId.trim()));
          if (!found) throw new Error(`未找到团队 '${teamId}'`);
          return found;
        }
        const list = store.listCachedTeams(sid);
        if (list.length === 0) throw new Error("当前会话暂无活跃团队，请先调用 team_create");
        return list[list.length - 1]!;
      };

      // 运行时写入范围与权限守卫：仅在成员执行上下文内生效，对单代理与队长零开销
      if (guards) {
        const captainOnlySet = new Set(CAPTAIN_ONLY_TOOLS);
        ctx.onDispose(
          guards.register({
            async beforeTool(name, args) {
              const memberCtx = memberExecutionStorage.getStore();
              if (!memberCtx) return undefined;
              if (captainOnlySet.has(name)) {
                return `权限拒绝：成员 '${memberCtx.memberName}' 无权调用队长工具 '${name}'`;
              }
              if ((name === "run_command" || name === "shell_exec" || name === "kill_job") && memberCtx.writeScope.length === 0) {
                return `权限拒绝：任务 '${memberCtx.taskId}' 为只读任务，禁止执行 ${name}；如需修改请调用 team_request_scope`;
              }
              if (FILE_WRITE_TOOLS.has(name)) {
                if (memberCtx.writeScope.length === 0) {
                  return `权限拒绝：任务 '${memberCtx.taskId}' 为只读任务，禁止调用 '${name}'；如需写入请调用 team_request_scope`;
                }
                const targets = extractTargetPaths(name, args);
                if (targets.length === 0) {
                  return `写入范围拒绝：无法解析工具 '${name}' 的目标写入路径，请明确指定路径`;
                }
                for (const p of targets) {
                  if (!pathWithinScope(p, memberCtx.writeScope, memberCtx.rootDir)) {
                    return `写入范围拒绝：路径 '${p}' 超出任务 '${memberCtx.taskId}' 的授权范围 [${memberCtx.writeScope.join(", ")}]，请调用 team_request_scope 向队长申请`;
                  }
                }
              }
              return undefined;
            },
            pending: () => undefined
          })
        );
      }

      const service: AgentTeamService = {
        listTeams(sessionId) {
          const sid = activeSid(sessionId);
          return store.listCachedTeams(sid).map((t) => buildSnapshotView(t, []));
        },
        getTeam(teamId, sessionId) {
          const sid = activeSid(sessionId);
          const t = store.getCachedTeam(sid, sanitizeKey(teamId));
          return t ? buildSnapshotView(t, []) : undefined;
        },
        async pauseTeam(teamId, sessionId) {
          const sid = activeSid(sessionId);
          const updated = await scheduler.cancelTeamRuns(sid, sanitizeKey(teamId), "paused");
          return updated ? buildSnapshotView(updated, await store.readMessages(sid, updated.id)) : undefined;
        },
        async resumeTeam(teamId, sessionId) {
          const sid = activeSid(sessionId);
          const id = sanitizeKey(teamId);
          const updated = await withTeamLock(teamLock(sid, id), async () => {
            const team = await store.loadTeam(sid, id);
            if (!team) return undefined;
            if (team.status === "paused") {
              team.status = "active";
              await store.saveTeam(team);
              emitTeamUpdated(team);
            }
            return team;
          });
          return updated ? buildSnapshotView(updated, await store.readMessages(sid, updated.id)) : undefined;
        },
        async cancelTeam(teamId, sessionId) {
          const sid = activeSid(sessionId);
          const updated = await scheduler.cancelTeamRuns(sid, sanitizeKey(teamId), "cancelled");
          return updated ? buildSnapshotView(updated, await store.readMessages(sid, updated.id)) : undefined;
        }
      };

      ctx.provide(AgentTeamServiceKey, service);

      const register = (def: Parameters<typeof tools.register>[0]): void => {
        ctx.onDispose(tools.register(def));
      };

      register({
        name: "team_create",
        description: "创建新的协作团队，调用者为队长。默认不自动启动团队，仅在复杂并行任务时使用。",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "团队名称" },
            goal: { type: "string", description: "团队总体目标（可选）" }
          },
          required: ["name"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const name = typeof args["name"] === "string" ? args["name"].trim() : "";
          if (!name) throw new Error("team_create 参数 name 必须是非空字符串");
          const sid = activeSid();
          const id = sanitizeKey(name);
          const goal = typeof args["goal"] === "string" && args["goal"].trim() ? args["goal"].trim() : undefined;
          const team = await withTeamLock(teamLock(sid, id), async () => {
            const existing = await store.loadTeam(sid, id);
            if (existing && existing.status !== "cancelled" && existing.status !== "completed") {
              throw new Error(`团队 '${id}' 已存在`);
            }
            const now = Date.now();
            const created: TeamState = {
              id,
              name,
              ...(goal !== undefined ? { goal } : {}),
              sessionId: sid,
              status: "active",
              taskSeq: 0,
              members: [],
              tasks: [],
              scopeRequests: [],
              createdAt: now,
              updatedAt: now
            };
            await store.saveTeam(created);
            emitTeamUpdated(created);
            return created;
          });
          return JSON.stringify(buildSnapshotView(team, []), null, 2);
        }
      });

      register({
        name: "team_add_member",
        description: "向团队添加成员（复用 SubagentService 执行与预算，支持指定已注册外部后端）。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string", description: "团队 ID（省略时取当前会话最近团队）" },
            name: { type: "string", description: "成员唯一名称" },
            role: { type: "string", description: "成员角色，如 researcher / engineer / reviewer" },
            backend: { type: "string", description: "子代理后端 ID，默认 builtin" },
            allowed_tools: { type: "array", items: { type: "string" }, description: "可选允许工具白名单" },
            denied_tools: { type: "array", items: { type: "string" }, description: "可选禁止工具黑名单" }
          },
          required: ["name"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const name = typeof args["name"] === "string" ? args["name"].trim() : "";
          if (!name || sanitizeKey(name) === CAPTAIN_NAME) {
            throw new Error("成员名称非法或与 captain 保留名冲突");
          }
          const updated = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            if (team.members.some((m) => sanitizeKey(m.name) === sanitizeKey(name) && m.status !== "removed")) {
              throw new Error(`成员 '${name}' 已存在`);
            }
            if (team.members.filter((m) => m.status !== "removed").length >= config.maxMembers) {
              throw new Error(`团队成员数量已达上限 (${config.maxMembers})`);
            }
            const backend = typeof args["backend"] === "string" && args["backend"].trim() ? args["backend"].trim() : "builtin";
            const allowedTools = args["allowed_tools"] !== undefined ? asStringArray(args["allowed_tools"]) : undefined;
            const deniedTools = args["denied_tools"] !== undefined ? asStringArray(args["denied_tools"]) : undefined;
            team.members.push({
              name,
              role: typeof args["role"] === "string" && args["role"].trim() ? args["role"].trim() : "worker",
              backend,
              ...(allowedTools !== undefined ? { allowedTools } : {}),
              ...(deniedTools !== undefined ? { deniedTools } : {}),
              status: "idle",
              joinedAt: Date.now()
            });
            await store.saveTeam(team);
            emitTeamUpdated(team);
            return team;
          });
          return JSON.stringify(buildSnapshotView(updated, []), null, 2);
        }
      });

      register({
        name: "team_remove_member",
        description: "移除成员并回收其未完成的任务。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            name: { type: "string" }
          },
          required: ["name"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const name = typeof args["name"] === "string" ? args["name"].trim() : "";
          const result = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const member = team.members.find((m) => m.name === name && m.status !== "removed");
            if (!member) throw new Error(`未找到活跃成员 '${name}'`);
            member.status = "removed";
            member.activeTaskId = undefined;
            const runId = member.activeRunId;
            member.activeRunId = undefined;
            for (const task of team.tasks) {
              if (task.assignee === name && !TERMINAL_TASK_STATUSES.has(task.status)) {
                revokeTaskAttempt(task, "pending");
                task.assignee = undefined;
              }
            }
            await store.saveTeam(team);
            emitTeamUpdated(team);
            return { team, runId };
          });
          if (result.runId) subagents.cancelRun(result.runId);
          return JSON.stringify(buildSnapshotView(result.team, []), null, 2);
        }
      });

      register({
        name: "team_create_task",
        description: "在团队 DAG 任务图中创建任务，自动校验循环依赖、无效引用与写入范围路径。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            subject: { type: "string", description: "任务标题" },
            description: { type: "string", description: "任务详细说明" },
            dependencies: { type: "array", items: { type: "string" }, description: "前置任务 ID 列表" },
            write_scope: { type: "array", items: { type: "string" }, description: "允许写入的工作区相对路径列表（省略或空数组表示只读）" },
            acceptance_criteria: { type: "array", items: { type: "string" }, description: "验收标准" },
            assignee: { type: "string", description: "可选指定成员名" },
            role: { type: "string", description: "可选期望角色" },
            backend: { type: "string", description: "可选后端 ID" },
            max_retries: { type: "integer", minimum: 0, maximum: 10, description: "最大显式重试次数" }
          },
          required: ["subject"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const subject = typeof args["subject"] === "string" ? args["subject"].trim() : "";
          if (!subject) throw new Error("team_create_task 参数 subject 必须是非空字符串");
          const created = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const id = `t${team.taskSeq + 1}`;
            const dependencies = asStringArray(args["dependencies"]);
            validateTaskDependencies(team.tasks, id, dependencies);
            const writeScope = normalizeScopeList(asStringArray(args["write_scope"]), config.rootDir);
            const assignee = typeof args["assignee"] === "string" && args["assignee"].trim() ? args["assignee"].trim() : undefined;
            if (assignee && assignee !== CAPTAIN_NAME) {
              if (!team.members.some((m) => m.name === assignee && m.status !== "removed")) {
                throw new Error(`指定的负责人 '${assignee}' 不在团队活跃成员中`);
              }
            }
            const now = Date.now();
            const task: TeamTask = {
              id,
              subject,
              ...(typeof args["description"] === "string" ? { description: args["description"] } : {}),
              status: "pending",
              ...(assignee !== undefined ? { assignee } : {}),
              ...(typeof args["role"] === "string" && args["role"].trim() ? { role: args["role"].trim() } : {}),
              dependencies,
              writeScope,
              ...(args["acceptance_criteria"] !== undefined ? { acceptanceCriteria: asStringArray(args["acceptance_criteria"]) } : {}),
              ...(typeof args["backend"] === "string" && args["backend"].trim() ? { backend: args["backend"].trim() } : {}),
              attempt: 0,
              maxRetries:
                typeof args["max_retries"] === "number" && Number.isInteger(args["max_retries"]) && args["max_retries"] >= 0
                  ? Math.min(10, args["max_retries"])
                  : config.defaultMaxRetries,
              createdAt: now,
              updatedAt: now
            };
            team.taskSeq += 1;
            team.tasks.push(task);
            await store.saveTeam(team);
            emitTaskUpdated(team, task);
            emitTeamUpdated(team);
            return task;
          });
          return JSON.stringify(created, null, 2);
        }
      });

      register({
        name: "team_dispatch",
        description: "原子认领前置依赖已完成且写入范围不冲突的就绪任务并并行派发给空闲成员。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            run_until_blocked: { type: "boolean", description: "是否循环推进直至无更多就绪任务或触发预算上限，默认 false" }
          },
          additionalProperties: false
        },
        async execute(args, signal) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const summary = args["run_until_blocked"] === true
            ? await scheduler.dispatchUntilBlocked(sid, base.id, signal)
            : await scheduler.dispatchBatch(sid, base.id, signal);
          const team = await store.loadTeam(sid, base.id);
          return JSON.stringify(
            {
              ...summary,
              budget: subagents.getBudgetSnapshot?.() ?? null,
              teamStatus: team?.status ?? "unknown"
            },
            null,
            2
          );
        }
      });

      register({
        name: "team_reassign_task",
        description: "队长显式重试或重派任务（受 maxRetries 限制），立即吊销旧 attempt_id 防止过期结果覆盖。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            task_id: { type: "string" },
            assignee: { type: "string", description: "新负责人成员名（省略则放回待认领池）" },
            reason: { type: "string" }
          },
          required: ["task_id"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const taskId = typeof args["task_id"] === "string" ? args["task_id"].trim() : "";
          const nextAssignee = typeof args["assignee"] === "string" && args["assignee"].trim() ? args["assignee"].trim() : undefined;
          const result = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const task = team.tasks.find((t) => t.id === taskId);
            if (!task) throw new Error(`未找到任务 '${taskId}'`);
            if (task.status === "completed") throw new Error(`已完成任务 '${taskId}' 不可重派`);
            if (task.attempt >= task.maxRetries + 1) {
              throw new Error(`任务 '${taskId}' 已达到最大重试上限 (maxRetries=${task.maxRetries})`);
            }
            if (nextAssignee && nextAssignee !== CAPTAIN_NAME) {
              if (!team.members.some((m) => m.name === nextAssignee && m.status !== "removed")) {
                throw new Error(`未找到活跃成员 '${nextAssignee}'`);
              }
            }
            const oldRunId = task.runId;
            revokeTaskAttempt(task, "pending", nextAssignee);
            task.error = typeof args["reason"] === "string" ? `已重派: ${args["reason"]}` : undefined;
            if (team.status === "completed") team.status = "active";
            await store.saveTeam(team);
            emitTaskUpdated(team, task);
            emitTeamUpdated(team);
            return { task, oldRunId };
          });
          if (result.oldRunId) subagents.cancelRun(result.oldRunId);
          return JSON.stringify(result.task, null, 2);
        }
      });

      register({
        name: "team_accept_task",
        description: "队长核对重启恢复的 needs_verification 任务或验收结果，将其标记为 completed/failed/cancelled。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            task_id: { type: "string" },
            status: { type: "string", enum: ["completed", "failed", "cancelled"] },
            output: { type: "string" },
            evidence: { type: "string" }
          },
          required: ["task_id", "status"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const taskId = typeof args["task_id"] === "string" ? args["task_id"].trim() : "";
          const status = args["status"] as TeamTaskStatus;
          const updated = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const task = team.tasks.find((t) => t.id === taskId);
            if (!task) throw new Error(`未找到任务 '${taskId}'`);
            const err = transitionError(task.status, status);
            if (err) throw new Error(err);
            revokeTaskAttempt(task, status);
            if (typeof args["output"] === "string") task.output = args["output"];
            if (typeof args["evidence"] === "string") task.evidence = args["evidence"];
            await store.saveTeam(team);
            emitTaskUpdated(team, task);
            emitTeamUpdated(team);
            return task;
          });
          return JSON.stringify(updated, null, 2);
        }
      });

      register({
        name: "team_control",
        description: "暂停、恢复或取消团队执行。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            action: { type: "string", enum: ["pause", "resume", "cancel"] }
          },
          required: ["action"],
          additionalProperties: false
        },
        async execute(args) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const action = args["action"];
          const view =
            action === "pause"
              ? await service.pauseTeam(base.id, sid)
              : action === "resume"
                ? await service.resumeTeam(base.id, sid)
                : await service.cancelTeam(base.id, sid);
          return JSON.stringify(view ?? null, null, 2);
        }
      });

      register({
        name: "team_handle_scope_request",
        description: "队长审批成员发起的写入范围变更请求；同意时经 ApprovalPort 二次确认并校验工作区边界。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            request_id: { type: "string" },
            approve: { type: "boolean" },
            note: { type: "string" }
          },
          required: ["request_id", "approve"],
          additionalProperties: false
        },
        async execute(args, signal) {
          requireCaptain();
          const sid = activeSid();
          const base = await resolveTeam(typeof args["team_id"] === "string" ? args["team_id"] : undefined, sid);
          const requestId = typeof args["request_id"] === "string" ? args["request_id"].trim() : "";
          const approve = args["approve"] === true;

          const req = base.scopeRequests.find((r) => r.id === requestId && r.status === "pending");
          if (!req) throw new Error(`未找到待审批的范围请求 '${requestId}'`);

          let finalApproved = approve;
          let resolutionNote = typeof args["note"] === "string" ? args["note"].trim() : undefined;

          if (approve) {
            for (const p of req.requestedPaths) {
              await resolveSafeWritePath(config.rootDir, p);
            }
            if (approval) {
              const allowed = await approval.requestApproval(
                {
                  toolName: "team_handle_scope_request",
                  targetScope: req.requestedPaths.join(", "),
                  summary: `团队成员 '${req.memberName}' 申请扩展任务 '${req.taskId}' 的写入范围：${req.reason}`,
                  argsHash: `scope:${requestId}`,
                  kind: "escalation",
                  requireExplicitConfirm: true
                },
                signal
              );
              if (!allowed) {
                finalApproved = false;
                resolutionNote = resolutionNote ?? "审批机制拒绝扩展写入范围";
              }
            }
          }

          const updated = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const targetReq = team.scopeRequests.find((r) => r.id === requestId);
            if (!targetReq) throw new Error(`未找到范围请求 '${requestId}'`);
            targetReq.status = finalApproved ? "approved" : "denied";
            targetReq.resolvedAt = Date.now();
            if (resolutionNote !== undefined) targetReq.resolutionNote = resolutionNote;
            if (finalApproved) {
              const task = team.tasks.find((t) => t.id === targetReq.taskId);
              if (task) {
                task.writeScope = normalizeScopeList([...task.writeScope, ...targetReq.requestedPaths], config.rootDir);
                task.updatedAt = Date.now();
                emitTaskUpdated(team, task);
              }
            }
            await store.saveTeam(team);
            emitTeamUpdated(team);
            return targetReq;
          });
          return JSON.stringify(updated, null, 2);
        }
      });

      register({
        name: "team_update_task",
        description: "更新当前任务状态与结果。成员必须携带当前 attempt_id，过期结果会被拒绝。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            task_id: { type: "string" },
            attempt_id: { type: "string" },
            status: { type: "string", enum: ["in_progress", "completed", "failed", "cancelled"] },
            output: { type: "string" },
            evidence: { type: "string" }
          },
          required: ["task_id", "status"],
          additionalProperties: false
        },
        async execute(args) {
          const memberCtx = memberExecutionStorage.getStore();
          const sid = memberCtx?.sessionId ?? activeSid();
          const base = await resolveTeam(
            memberCtx?.teamId ?? (typeof args["team_id"] === "string" ? args["team_id"] : undefined),
            sid
          );
          const taskId = typeof args["task_id"] === "string" ? args["task_id"].trim() : "";
          const status = args["status"] as TeamTaskStatus;
          const attemptId = typeof args["attempt_id"] === "string" ? args["attempt_id"] : undefined;

          const updated = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const task = team.tasks.find((t) => t.id === taskId);
            if (!task) throw new Error(`未找到任务 '${taskId}'`);
            if (memberCtx && task.assignee !== memberCtx.memberName) {
              throw new Error(`权限拒绝：任务 '${taskId}' 负责人是 '${task.assignee ?? "未分配"}'`);
            }
            if (memberCtx || task.attemptId || attemptId !== undefined) {
              verifyAttemptId(task, attemptId ?? memberCtx?.attemptId);
            }
            const err = transitionError(task.status, status);
            if (err) throw new Error(err);
            task.status = status;
            if (typeof args["output"] === "string") task.output = args["output"];
            if (typeof args["evidence"] === "string") task.evidence = args["evidence"];
            task.updatedAt = Date.now();
            await store.saveTeam(team);
            emitTaskUpdated(team, task);
            emitTeamUpdated(team);
            return task;
          });
          return JSON.stringify(updated, null, 2);
        }
      });

      register({
        name: "team_send_message",
        description: "向队长或指定成员发送有界、可去重的团队消息。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            to: { type: "string", description: "captain 或成员名称" },
            content: { type: "string" },
            dedupe_key: { type: "string", description: "可选去重键" }
          },
          required: ["to", "content"],
          additionalProperties: false
        },
        async execute(args) {
          const memberCtx = memberExecutionStorage.getStore();
          const sid = memberCtx?.sessionId ?? activeSid();
          const base = await resolveTeam(
            memberCtx?.teamId ?? (typeof args["team_id"] === "string" ? args["team_id"] : undefined),
            sid
          );
          const to = typeof args["to"] === "string" ? args["to"].trim() : "";
          const content = typeof args["content"] === "string" ? args["content"].trim() : "";
          if (!to || !content) throw new Error("team_send_message 需要非空 to 与 content");
          const from = memberCtx?.memberName ?? CAPTAIN_NAME;
          const { message, deduplicated } = await store.appendMessage(sid, base.id, {
            from,
            to,
            kind: from === CAPTAIN_NAME ? "message" : "report",
            content,
            ...(typeof args["dedupe_key"] === "string" && args["dedupe_key"].trim()
              ? { dedupeKey: args["dedupe_key"].trim() }
              : {})
          });
          if (!deduplicated) {
            emitMessageSent(base, message.id, message.from, message.to, message.kind);
          }
          return JSON.stringify({ message, deduplicated }, null, 2);
        }
      });

      register({
        name: "team_request_scope",
        description: "成员申请更改当前任务的约束或写入范围，提交给队长并经审批机制处理。",
        parameters: {
          type: "object",
          properties: {
            team_id: { type: "string" },
            task_id: { type: "string" },
            paths: { type: "array", items: { type: "string" } },
            reason: { type: "string" }
          },
          required: ["paths", "reason"],
          additionalProperties: false
        },
        async execute(args) {
          const memberCtx = memberExecutionStorage.getStore();
          const sid = memberCtx?.sessionId ?? activeSid();
          const base = await resolveTeam(
            memberCtx?.teamId ?? (typeof args["team_id"] === "string" ? args["team_id"] : undefined),
            sid
          );
          const taskId = memberCtx?.taskId ?? (typeof args["task_id"] === "string" ? args["task_id"].trim() : "");
          const memberName = memberCtx?.memberName ?? "unknown";
          const requestedPaths = normalizeScopeList(asStringArray(args["paths"]), config.rootDir);
          if (requestedPaths.length === 0) throw new Error("paths 必须包含至少一个合法相对路径");
          const reason = typeof args["reason"] === "string" ? args["reason"].trim() : "";

          const req = await withTeamLock(teamLock(sid, base.id), async () => {
            const team = await store.loadTeam(sid, base.id);
            if (!team) throw new Error(`团队 '${base.id}' 不存在`);
            const created: TeamScopeRequest = {
              id: `sr-${randomUUID().slice(0, 8)}`,
              taskId,
              memberName,
              requestedPaths,
              reason,
              status: "pending",
              createdAt: Date.now()
            };
            team.scopeRequests.push(created);
            await store.saveTeam(team);
            const { message } = await store.appendMessage(sid, team.id, {
              from: memberName,
              to: CAPTAIN_NAME,
              kind: "scope_request",
              content: `申请扩展任务 ${taskId} 写入范围 [${requestedPaths.join(", ")}]，原因：${reason}（request_id=${created.id}）`,
              dedupeKey: `scope:${created.id}`
            });
            emitMessageSent(team, message.id, message.from, message.to, message.kind);
            emitTeamUpdated(team);
            return created;
          });
          return JSON.stringify(req, null, 2);
        }
      });

      register({
        name: "team_status",
        description: "查看团队真实状态、任务 DAG 依赖、尝试编号、范围申请、消息队列与子代理共享预算。",
        metadata: { readOnly: true },
        parameters: {
          type: "object",
          properties: { team_id: { type: "string" } },
          additionalProperties: false
        },
        async execute(args) {
          const memberCtx = memberExecutionStorage.getStore();
          const sid = memberCtx?.sessionId ?? activeSid();
          const base = await resolveTeam(
            memberCtx?.teamId ?? (typeof args["team_id"] === "string" ? args["team_id"] : undefined),
            sid
          );
          const messages = await store.readMessages(sid, base.id);
          return JSON.stringify(
            {
              ...buildSnapshotView(base, messages),
              scopeRequests: base.scopeRequests,
              budget: subagents.getBudgetSnapshot?.() ?? null
            },
            null,
            2
          );
        }
      });

      const commands = ctx.getOptional(CommandRegistryKey);
      const dialog = ctx.getOptional(DialogServiceKey);
      if (commands) {
        ctx.onDispose(
          commands.register({
            name: "/team",
            aliases: ["/teams"],
            description: "查看与控制团队编排 (/team [status|pause|resume|cancel|start <目标>])",
            usage: "/team [status|pause|resume|cancel|start <目标>]",
            async execute(cmdCtx) {
              const sid = activeSid();
              const sub = cmdCtx.args[0]?.toLowerCase() ?? "";
              if (sub === "start") {
                const goal = cmdCtx.rawArgs.slice(sub.length).trim();
                if (!goal) {
                  cmdCtx.io.warn("用法：/team start <任务目标>");
                  return;
                }
                return {
                  action: "prompt",
                  prompt: `请评估是否适合团队并行执行，若适合则使用 team_create / team_add_member / team_create_task / team_dispatch 工具拆分并协调以下目标：\n${goal}`
                };
              }
              if (sub === "pause" || sub === "resume" || sub === "cancel") {
                const targetId = cmdCtx.args[1] ?? store.listCachedTeams(sid).at(-1)?.id;
                if (!targetId) {
                  cmdCtx.io.info("当前会话暂无团队。");
                  return;
                }
                const res =
                  sub === "pause"
                    ? await service.pauseTeam(targetId, sid)
                    : sub === "resume"
                      ? await service.resumeTeam(targetId, sid)
                      : await service.cancelTeam(targetId, sid);
                cmdCtx.io.info(res ? `团队 '${res.name}' 状态已更新为：${res.status}` : `未找到团队 '${targetId}'`);
                return;
              }
              const teams = store.listCachedTeams(sid);
              if (teams.length === 0) {
                cmdCtx.io.info("当前会话暂无团队（可使用 /team start <目标> 发起）。");
                return;
              }
              if (dialog && sub !== "status") {
                const team = teams[teams.length - 1]!;
                const depths = computeTaskDepths(team.tasks);
                const budget = subagents.getBudgetSnapshot?.();
                dialog.openModal({
                  title: `团队编排: ${team.name} (/team)`,
                  subtitle: `状态: ${team.status} · 成员 ${team.members.filter((m) => m.status !== "removed").length} · 任务 ${team.tasks.length}${budget ? ` · 共享步数 ${budget.usedSteps}/${budget.maxTotalSteps}` : ""}`,
                  items: team.tasks.map((t) => ({
                    id: t.id,
                    label: `[L${depths.get(t.id) ?? 0}] ${t.id} ${t.subject}`,
                    badge: t.status,
                    description: `${t.assignee ?? "未分配"} · attempt=${t.attempt}${t.dependencies.length > 0 ? ` · deps=${t.dependencies.join(",")}` : ""}${t.writeScope.length > 0 ? ` · write=${t.writeScope.join(",")}` : " ·只读"}`
                  })),
                  actions: [
                    { key: "p", label: team.status === "paused" ? "恢复团队" : "暂停团队" },
                    { key: "x", label: "取消团队" }
                  ],
                  async onAction(actionKey) {
                    if (actionKey === "p") {
                      if (team.status === "paused") await service.resumeTeam(team.id, sid);
                      else await service.pauseTeam(team.id, sid);
                      dialog.updateModal({ statusMessage: `团队状态已更新为 ${team.status}` });
                    } else if (actionKey === "x") {
                      await service.cancelTeam(team.id, sid);
                      dialog.updateModal({ statusMessage: `已取消团队 ${team.name}` });
                    }
                  }
                });
                return;
              }
              const budget = subagents.getBudgetSnapshot?.();
              if (budget) {
                cmdCtx.io.info(`共享预算：步数 ${budget.usedSteps}/${budget.maxTotalSteps} · 工具 ${budget.usedToolCalls}/${budget.maxTotalToolCalls} · 活跃 ${budget.activeRuns}`);
              }
              for (const team of teams) {
                const depths = computeTaskDepths(team.tasks);
                cmdCtx.io.info(`团队 ${team.name} (${team.id}) [${team.status}] — 成员 ${team.members.length} / 任务 ${team.tasks.length}`);
                for (const t of team.tasks) {
                  cmdCtx.io.raw(`  [L${depths.get(t.id) ?? 0}] ${t.id} [${t.status}] ${t.subject} -> ${t.assignee ?? "未分配"} (attempt=${t.attempt}${t.dependencies.length > 0 ? `, deps=${t.dependencies.join(",")}` : ""})`);
                }
              }
            }
          })
        );
      }

      const web = ctx.getOptional(WebServerServiceKey);
      if (web?.registerRoute) {
        ctx.onDispose(
          web.registerRoute({
            pluginId: "agent-teams",
            method: "GET",
            subpath: "state",
            async handler(req) {
              const sid = activeSid(req.query.get("sessionId") ?? undefined);
              const teams = await Promise.all(
                store.listCachedTeams(sid).map(async (t) =>
                  buildSnapshotView(t, await store.readMessages(sid, t.id))
                )
              );
              return {
                status: 200,
                body: {
                  sessionId: sid,
                  teams,
                  budget: subagents.getBudgetSnapshot?.() ?? null,
                  backends: subagents.listBackends()
                }
              };
            }
          })
        );
        ctx.onDispose(
          web.registerRoute({
            pluginId: "agent-teams",
            method: "POST",
            subpath: "control",
            async handler(req) {
              const body = typeof req.body === "object" && req.body !== null && !Array.isArray(req.body)
                ? (req.body as Record<string, unknown>)
                : {};
              const sid = activeSid(typeof body["sessionId"] === "string" ? body["sessionId"] : undefined);
              const teamId = typeof body["teamId"] === "string" ? body["teamId"].trim() : "";
              const action = body["action"];
              if (!teamId || (action !== "pause" && action !== "resume" && action !== "cancel")) {
                return { status: 400, body: { error: "需要有效的 teamId 与 action (pause|resume|cancel)" } };
              }
              const view =
                action === "pause"
                  ? await service.pauseTeam(teamId, sid)
                  : action === "resume"
                    ? await service.resumeTeam(teamId, sid)
                    : await service.cancelTeam(teamId, sid);
              if (!view) return { status: 404, body: { error: `未找到团队 '${teamId}'` } };
              return { status: 200, body: { team: view } };
            }
          })
        );
      }
      if (web?.registerPanel) {
        ctx.onDispose(
          web.registerPanel({
            id: "agent-teams-panel",
            pluginId: "agent-teams",
            title: "团队编排",
            description: "查看任务 DAG 依赖、角色状态、共享预算与团队暂停/取消。",
            apiPath: "/api/plugins/agent-teams/state"
          })
        );
      }

      ctx.onDispose(() => {
        scheduler.disposeAll();
        store.clearMemory();
      });
    }
  });
}
