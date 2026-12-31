/**
 * 团队编排插件 — 核心数据结构与权限常量
 *
 * 状态模型与 attempt_id 防过期机制参考并适配自 MIT 许可项目
 * dsh-agent-teams v0.1.13 (Copyright (c) 2026 程序员阿江(Relakkes), MIT License)。
 */

import type { TeamStatus, TeamTaskStatus } from "../../contracts/services.ts";

export type { TeamStatus, TeamTaskStatus };

export const CAPTAIN_NAME = "captain";

export const TERMINAL_TASK_STATUSES: ReadonlySet<TeamTaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled"
]);

export const CAPTAIN_ONLY_TOOLS: readonly string[] = [
  "team_create",
  "team_add_member",
  "team_remove_member",
  "team_create_task",
  "team_dispatch",
  "team_reassign_task",
  "team_accept_task",
  "team_control",
  "team_handle_scope_request"
];

/** 团队成员在自身身份、任务与有效 attempt_id 范围内协作所需的基础工具 */
export const MEMBER_COLLABORATION_TOOLS: readonly string[] = [
  "team_update_task",
  "team_send_message",
  "team_request_scope",
  "team_status"
];

export const MUTATING_TOOLS: readonly string[] = [
  "write_file",
  "edit_file",
  "apply_patch",
  "delete_path",
  "create_directory",
  "copy_file",
  "move_file",
  "export_document",
  "convert_document",
  "run_command",
  "kill_job",
  "shell_exec"
];

export interface TeamTask {
  id: string;
  subject: string;
  description?: string | undefined;
  status: TeamTaskStatus;
  assignee?: string | undefined;
  role?: string | undefined;
  dependencies: string[];
  writeScope: string[];
  acceptanceCriteria?: string[] | undefined;
  backend?: string | undefined;
  attempt: number;
  maxRetries: number;
  attemptId?: string | undefined;
  runId?: string | undefined;
  output?: string | undefined;
  evidence?: string | undefined;
  error?: string | undefined;
  createdAt: number;
  updatedAt: number;
}

export interface TeamMember {
  name: string;
  role: string;
  backend: string;
  allowedTools?: string[] | undefined;
  deniedTools?: string[] | undefined;
  status: "idle" | "working" | "removed";
  activeTaskId?: string | undefined;
  activeRunId?: string | undefined;
  joinedAt: number;
}

export interface TeamMessage {
  id: string;
  from: string;
  to: string;
  kind: "report" | "message" | "scope_request" | "system";
  content: string;
  dedupeKey?: string | undefined;
  status: "queued" | "delivered" | "read" | "rejected";
  createdAt: number;
}

export interface TeamScopeRequest {
  id: string;
  taskId: string;
  memberName: string;
  requestedPaths: string[];
  reason: string;
  status: "pending" | "approved" | "denied";
  createdAt: number;
  resolvedAt?: number | undefined;
  resolutionNote?: string | undefined;
}

export interface TeamState {
  id: string;
  name: string;
  goal?: string | undefined;
  sessionId: string;
  status: TeamStatus;
  taskSeq: number;
  members: TeamMember[];
  tasks: TeamTask[];
  scopeRequests: TeamScopeRequest[];
  createdAt: number;
  updatedAt: number;
}

export interface MemberExecutionContext {
  readonly teamId: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly memberName: string;
  readonly attemptId: string;
  readonly writeScope: readonly string[];
  readonly rootDir: string;
}

export interface AgentTeamsPluginConfig {
  readonly rootDir: string;
  readonly workspaceStateDir: string;
  readonly maxMembers: number;
  readonly defaultMaxRetries: number;
  readonly maxMessagesPerInbox: number;
  readonly maxDependencySummaryChars: number;
}
