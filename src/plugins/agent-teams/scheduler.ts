/**
 * 团队编排插件 — 原子认领、并行派发与 attempt_id 结果校验调度器
 *
 * 直接复用 SubagentService 执行成员任务、共享预算、并发限制、深度限制及外部后端；
 * 不另造模型运行器、预算追踪器或并发信号量。
 *
 * 原子认领、失败回滚与防过期语义参考并适配自 MIT 许可项目
 * dsh-agent-teams v0.1.13 (Copyright (c) 2026 程序员阿江(Relakkes), MIT License)。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { SubagentRunRecord, SubagentService } from "../../contracts/services.ts";
import { isTaskReady, scopesConflict } from "./graph.ts";
import { beginTaskAttempt, revokeTaskAttempt, type TeamStore, withTeamLock } from "./state.ts";
import {
  CAPTAIN_NAME,
  CAPTAIN_ONLY_TOOLS,
  MEMBER_COLLABORATION_TOOLS,
  MUTATING_TOOLS,
  TERMINAL_TASK_STATUSES,
  type AgentTeamsPluginConfig,
  type MemberExecutionContext,
  type TeamMember,
  type TeamState,
  type TeamTask
} from "./types.ts";

export const memberExecutionStorage = new AsyncLocalStorage<MemberExecutionContext>();

interface DispatchTicket {
  readonly taskId: string;
  readonly subject: string;
  readonly description?: string | undefined;
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly dependencies: readonly string[];
  readonly writeScope: readonly string[];
  readonly memberName: string;
  readonly memberRole: string;
  readonly backend: string;
  readonly allowedTools?: readonly string[] | undefined;
  readonly deniedTools?: readonly string[] | undefined;
  readonly attempt: number;
  readonly attemptId: string;
}

export interface DispatchSummary {
  readonly dispatched: readonly {
    taskId: string;
    memberName: string;
    attemptId: string;
    status: string;
    backend: string;
    runId?: string | undefined;
    steps?: number | undefined;
    toolCallsExecuted?: number | undefined;
  }[];
  readonly stoppedReason?: string | undefined;
}

export interface SchedulerHooks {
  readonly onTeamChanged?: (team: TeamState) => void;
  readonly onTaskChanged?: (team: TeamState, task: TeamTask) => void;
  readonly onMessageSent?: (team: TeamState, messageId: string, from: string, to: string, kind: string) => void;
}

interface MemberToolPolicy {
  readonly allowedTools?: readonly string[] | undefined;
  readonly deniedTools: readonly string[];
  readonly canUpdateTask: boolean;
  readonly canRequestScope: boolean;
}

/**
 * 合并成员业务工具白名单与团队协作基础工具，始终保持队长专属工具、显式黑名单
 * 及只读任务的写操作限制优先级最高。
 */
export function resolveMemberToolPolicy(ticket: Pick<DispatchTicket, "allowedTools" | "deniedTools" | "writeScope">): MemberToolPolicy {
  const deniedSet = new Set<string>([
    ...CAPTAIN_ONLY_TOOLS,
    ...(ticket.deniedTools ?? []),
    ...(ticket.writeScope.length === 0 ? MUTATING_TOOLS : [])
  ]);
  const allowedTools = ticket.allowedTools
    ? [...new Set([...ticket.allowedTools, ...MEMBER_COLLABORATION_TOOLS])].filter(
        (name) => !deniedSet.has(name)
      )
    : undefined;
  const allowSet = allowedTools ? new Set(allowedTools) : undefined;
  const isAvailable = (toolName: string): boolean =>
    !deniedSet.has(toolName) && (allowSet === undefined || allowSet.has(toolName));

  return {
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    deniedTools: [...deniedSet],
    canUpdateTask: isAvailable("team_update_task"),
    canRequestScope: isAvailable("team_request_scope")
  };
}

export class TeamScheduler {
  private readonly store: TeamStore;
  private readonly subagents: SubagentService;
  private readonly config: AgentTeamsPluginConfig;
  private readonly hooks: SchedulerHooks;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(options: {
    store: TeamStore;
    subagents: SubagentService;
    config: AgentTeamsPluginConfig;
    hooks?: SchedulerHooks | undefined;
  }) {
    this.store = options.store;
    this.subagents = options.subagents;
    this.config = options.config;
    this.hooks = options.hooks ?? {};
  }

  private lockKey(sessionId: string, teamId: string): string {
    return `team:${this.config.rootDir}:${sessionId}:${teamId}`;
  }

  private selectMemberForTask(team: TeamState, task: TeamTask, busyMembers: ReadonlySet<string>): TeamMember | undefined {
    const active = team.members.filter((m) => m.status !== "removed" && !busyMembers.has(m.name));
    if (task.assignee && task.assignee !== CAPTAIN_NAME) {
      return active.find((m) => m.name === task.assignee && m.status === "idle");
    }
    if (task.role) {
      const byRole = active.find((m) => m.status === "idle" && m.role === task.role);
      if (byRole) return byRole;
    }
    return active.find((m) => m.status === "idle");
  }

  private buildDependencySummary(team: TeamState, task: TeamTask): string {
    if (task.dependencies.length === 0) return "";
    const lines: string[] = ["前置依赖产物摘要（仅含直接依赖，未复制完整父会话上下文）："];
    const maxChars = Math.max(200, this.config.maxDependencySummaryChars);
    for (const depId of task.dependencies) {
      const dep = team.tasks.find((t) => t.id === depId);
      if (!dep) continue;
      const out = (dep.output ?? "(无输出摘要)").trim().slice(0, maxChars);
      lines.push(`- [${dep.id}] ${dep.subject}: ${out}`);
      if (dep.evidence) {
        lines.push(`  验收证据: ${dep.evidence.trim().slice(0, 300)}`);
      }
    }
    return lines.join("\n");
  }

  private async buildMemberPrompt(team: TeamState, ticket: DispatchTicket, toolPolicy: MemberToolPolicy): Promise<string> {
    const depSummary = this.buildDependencySummary(team, {
      id: ticket.taskId,
      subject: ticket.subject,
      dependencies: [...ticket.dependencies],
      writeScope: [...ticket.writeScope],
      status: "claimed",
      attempt: ticket.attempt,
      maxRetries: this.config.defaultMaxRetries,
      createdAt: 0,
      updatedAt: 0
    });
    const allMsgs = await this.store.readMessages(team.sessionId, team.id);
    const unread = allMsgs.filter((m) => m.to === ticket.memberName && m.status === "queued");
    if (unread.length > 0) {
      await this.store.markMessagesStatus(
        team.sessionId,
        team.id,
        ticket.memberName,
        unread.map((m) => m.id),
        "delivered"
      );
    }

    const parts = [
      `你是团队 "${team.name}" 的成员 "${ticket.memberName}"（角色：${ticket.memberRole}）。`,
      `你仅有权执行分配给你的当前任务，不得调用队长管理类工具。`,
      `团队 ID: ${team.id}`,
      `任务 ID: ${ticket.taskId} — ${ticket.subject}`,
      `尝试编号: attempt=${ticket.attempt}, attempt_id=${ticket.attemptId}`,
      ticket.writeScope.length > 0
        ? `允许写入范围: ${ticket.writeScope.join(", ")}（超出范围将被拦截${toolPolicy.canRequestScope ? "，如需扩展请调用 team_request_scope" : ""}）`
        : "写入权限: 只读任务（禁止修改工作区文件）"
    ];
    if (ticket.description) parts.push(`\n任务说明:\n${ticket.description}`);
    if (ticket.acceptanceCriteria && ticket.acceptanceCriteria.length > 0) {
      parts.push(`\n验收标准:\n${ticket.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`);
    }
    if (depSummary) parts.push(`\n${depSummary}`);
    if (unread.length > 0) {
      parts.push(
        `\n待处理团队消息:\n${unread.map((m) => `- [来自 ${m.from}] ${m.content}`).join("\n")}`
      );
      await this.store.markMessagesStatus(
        team.sessionId,
        team.id,
        ticket.memberName,
        unread.map((m) => m.id),
        "read"
      );
    }
    parts.push(
      toolPolicy.canUpdateTask
        ? `\n完成后请调用 team_update_task（携带 task_id="${ticket.taskId}"、attempt_id="${ticket.attemptId}"、status="completed" 或 "failed"、output 与验收 evidence）；若无法继续请在最终回复中给出明确结果与证据。`
        : `\n完成后请在最终回复中给出明确结果与验收 evidence（当前工具集未启用 team_update_task）。`
    );
    return parts.join("\n");
  }

  async dispatchBatch(sessionId: string, teamId: string, signal?: AbortSignal): Promise<DispatchSummary> {
    const tickets = await withTeamLock(this.lockKey(sessionId, teamId), async (): Promise<DispatchTicket[]> => {
      const team = await this.store.loadTeam(sessionId, teamId);
      if (!team || team.status !== "active") return [];

      const selected: DispatchTicket[] = [];
      const busyMembers = new Set<string>();
      const batchScopes: string[][] = [];

      for (const task of team.tasks) {
        if (!isTaskReady(team.tasks, task)) continue;
        // 避免同批次派发两个写入范围冲突的任务
        if (batchScopes.some((s) => scopesConflict(s, task.writeScope))) continue;
        const member = this.selectMemberForTask(team, task, busyMembers);
        if (!member) continue;

        const attemptId = beginTaskAttempt(task, member.name);
        member.status = "working";
        member.activeTaskId = task.id;
        busyMembers.add(member.name);
        batchScopes.push([...task.writeScope]);
        selected.push({
          taskId: task.id,
          subject: task.subject,
          ...(task.description !== undefined ? { description: task.description } : {}),
          ...(task.acceptanceCriteria !== undefined ? { acceptanceCriteria: task.acceptanceCriteria } : {}),
          dependencies: [...task.dependencies],
          writeScope: [...task.writeScope],
          memberName: member.name,
          memberRole: member.role,
          backend: task.backend ?? member.backend ?? "builtin",
          ...(member.allowedTools !== undefined ? { allowedTools: member.allowedTools } : {}),
          ...(member.deniedTools !== undefined ? { deniedTools: member.deniedTools } : {}),
          attempt: task.attempt,
          attemptId
        });
      }

      if (selected.length > 0) {
        await this.store.saveTeam(team);
        this.hooks.onTeamChanged?.(team);
        for (const t of selected) {
          const task = team.tasks.find((item) => item.id === t.taskId);
          if (task) this.hooks.onTaskChanged?.(team, task);
        }
      }
      return selected;
    });

    if (tickets.length === 0) {
      return { dispatched: [] };
    }

    const teamSnapshot = await this.store.loadTeam(sessionId, teamId);
    if (!teamSnapshot) {
      return { dispatched: [] };
    }

    let stoppedReason: string | undefined;
    const results = await Promise.all(
      tickets.map(async (ticket) => {
        const toolPolicy = resolveMemberToolPolicy(ticket);
        const prompt = await this.buildMemberPrompt(teamSnapshot, ticket, toolPolicy);
        const controller = new AbortController();
        const ctrlKey = `${teamId}:${ticket.taskId}:${ticket.attemptId}`;
        this.activeControllers.set(ctrlKey, controller);
        const combinedSignal = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;

        const execCtx: MemberExecutionContext = {
          teamId,
          sessionId,
          taskId: ticket.taskId,
          memberName: ticket.memberName,
          attemptId: ticket.attemptId,
          writeScope: ticket.writeScope,
          rootDir: this.config.rootDir
        };

        let run: SubagentRunRecord | undefined;
        let spawnErr: string | undefined;
        try {
          run = await memberExecutionStorage.run(execCtx, () =>
            this.subagents.spawn(
              {
                task: prompt,
                role: ticket.memberRole,
                mode: "isolated",
                backend: ticket.backend,
                allowNestedSpawn: false,
                ...(toolPolicy.allowedTools ? { allowedTools: toolPolicy.allowedTools } : {}),
                deniedTools: [...toolPolicy.deniedTools]
              },
              combinedSignal
            )
          );
        } catch (err: unknown) {
          spawnErr = err instanceof Error ? err.message : String(err);
        } finally {
          this.activeControllers.delete(ctrlKey);
        }

        const reconciledStatus = await this.reconcileResult(sessionId, teamId, ticket, run, spawnErr);
        if (run?.status === "budget_exhausted") {
          stoppedReason = "budget_exhausted";
        }
        return {
          taskId: ticket.taskId,
          memberName: ticket.memberName,
          attemptId: ticket.attemptId,
          status: reconciledStatus,
          backend: ticket.backend,
          ...(run?.runId !== undefined ? { runId: run.runId } : {}),
          ...(run?.steps !== undefined ? { steps: run.steps } : {}),
          ...(run?.toolCallsExecuted !== undefined ? { toolCallsExecuted: run.toolCallsExecuted } : {})
        };
      })
    );

    return {
      dispatched: results,
      ...(stoppedReason !== undefined ? { stoppedReason } : {})
    };
  }

  private async reconcileResult(
    sessionId: string,
    teamId: string,
    ticket: DispatchTicket,
    run: SubagentRunRecord | undefined,
    spawnErr: string | undefined
  ): Promise<string> {
    return withTeamLock(this.lockKey(sessionId, teamId), async () => {
      const team = await this.store.loadTeam(sessionId, teamId);
      if (!team) return "team_missing";
      const task = team.tasks.find((t) => t.id === ticket.taskId);
      const member = team.members.find((m) => m.name === ticket.memberName);
      if (member && member.activeTaskId === ticket.taskId && member.status !== "removed") {
        member.status = "idle";
        member.activeTaskId = undefined;
        member.activeRunId = undefined;
      }
      if (!task) {
        await this.store.saveTeam(team);
        return "task_missing";
      }
      // 关键防过期校验：若 attempt_id 已被重派/暂停/取消轮换，则拒绝覆盖新状态
      if (task.attemptId !== ticket.attemptId) {
        await this.store.saveTeam(team);
        return "stale_ignored";
      }

      if (run) {
        task.runId = run.runId;
      }
      if (!TERMINAL_TASK_STATUSES.has(task.status)) {
        if (!run) {
          task.status = "failed";
          task.error = spawnErr ?? "派发子代理失败";
        } else if (run.status === "completed") {
          task.status = "completed";
          task.output = task.output ?? run.reply ?? "";
          task.evidence = task.evidence ?? `runId=${run.runId}, steps=${run.steps}, tools=${run.toolCallsExecuted}`;
        } else if (run.status === "budget_exhausted") {
          task.status = "failed";
          task.error = run.error ?? run.reply ?? "子代理共享或局部预算耗尽";
        } else if (run.status === "cancelled") {
          if (team.status === "paused") {
            revokeTaskAttempt(task, task.writeScope.length > 0 ? "needs_verification" : "pending");
            task.error = "团队已暂停，任务中断";
          } else {
            revokeTaskAttempt(task, "cancelled");
            task.error = run.error ?? "任务已取消";
          }
        } else {
          task.status = "failed";
          task.error = run.error ?? "任务执行失败";
        }
        task.updatedAt = Date.now();
      }

      const allDone = team.tasks.length > 0 && team.tasks.every((t) => t.status === "completed");
      if (allDone && team.status === "active") {
        team.status = "completed";
      }

      await this.store.saveTeam(team);
      const { message } = await this.store.appendMessage(sessionId, teamId, {
        from: ticket.memberName,
        to: CAPTAIN_NAME,
        kind: "report",
        content: `任务 ${ticket.taskId}（attempt ${ticket.attempt}）结束，状态：${task.status}${task.error ? `，原因：${task.error}` : ""}`,
        dedupeKey: `report:${ticket.taskId}:${ticket.attemptId}`,
        status: "delivered"
      });
      this.hooks.onMessageSent?.(team, message.id, message.from, message.to, message.kind);
      this.hooks.onTaskChanged?.(team, task);
      this.hooks.onTeamChanged?.(team);
      return task.status;
    });
  }

  async dispatchUntilBlocked(sessionId: string, teamId: string, signal?: AbortSignal): Promise<DispatchSummary> {
    const allDispatched: DispatchSummary["dispatched"][number][] = [];
    let stoppedReason: string | undefined;
    const team = await this.store.loadTeam(sessionId, teamId);
    const maxRounds = Math.max(1, (team?.tasks.length ?? 0) + 1);
    for (let round = 0; round < maxRounds; round += 1) {
      if (signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }
      const res = await this.dispatchBatch(sessionId, teamId, signal);
      allDispatched.push(...res.dispatched);
      if (res.stoppedReason) {
        stoppedReason = res.stoppedReason;
        break;
      }
      if (res.dispatched.length === 0) break;
    }
    return {
      dispatched: allDispatched,
      ...(stoppedReason !== undefined ? { stoppedReason } : {})
    };
  }

  async cancelTeamRuns(sessionId: string, teamId: string, nextTeamStatus: "paused" | "cancelled"): Promise<TeamState | undefined> {
    const runIdsToCancel: string[] = [];
    const updated = await withTeamLock(this.lockKey(sessionId, teamId), async () => {
      const team = await this.store.loadTeam(sessionId, teamId);
      if (!team) return undefined;
      team.status = nextTeamStatus;
      for (const task of team.tasks) {
        if (task.runId) runIdsToCancel.push(task.runId);
        if (task.status === "claimed" || task.status === "in_progress") {
          const nextTaskStatus = nextTeamStatus === "cancelled"
            ? "cancelled"
            : task.writeScope.length > 0
              ? "needs_verification"
              : "pending";
          revokeTaskAttempt(task, nextTaskStatus);
        } else if (nextTeamStatus === "cancelled" && !TERMINAL_TASK_STATUSES.has(task.status)) {
          revokeTaskAttempt(task, "cancelled");
        }
      }
      for (const member of team.members) {
        if (member.status === "working") {
          member.status = "idle";
          member.activeTaskId = undefined;
          member.activeRunId = undefined;
        }
      }
      await this.store.saveTeam(team);
      this.hooks.onTeamChanged?.(team);
      return team;
    });

    for (const [key, ctrl] of this.activeControllers.entries()) {
      if (key.startsWith(`${teamId}:`)) {
        ctrl.abort();
      }
    }
    for (const runId of runIdsToCancel) {
      this.subagents.cancelRun(runId);
    }
    return updated;
  }

  disposeAll(): void {
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort();
    }
    this.activeControllers.clear();
  }
}
