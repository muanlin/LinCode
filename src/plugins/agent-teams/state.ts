/**
 * 团队编排插件 — 持久化、互斥锁、状态转换与有界去重消息队列
 *
 * 锁队列、sanitizeKey、Windows 安全原子替换、状态转换表与 attempt_id 语义参考并适配自
 * MIT 许可项目 dsh-agent-teams v0.1.13 (Copyright (c) 2026 程序员阿江(Relakkes), MIT License)。
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveSafeWritePath } from "../../core/path-guard.ts";
import type { TeamMessage, TeamState, TeamTask, TeamTaskStatus } from "./types.ts";

const locks = new Map<string, Promise<unknown>>();
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST", "ENOTEMPTY"]);

export async function withTeamLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  locks.set(key, previous.then(() => gate));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

export function sanitizeKey(name: string): string {
  const cleaned = name
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) {
    return `k-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
  }
  const chars = [...cleaned];
  if (chars.length > 48) {
    return `${chars.slice(0, 48).join("")}-${createHash("sha256").update(name).digest("hex").slice(0, 8)}`;
  }
  return cleaned;
}

export const TASK_TRANSITIONS: Readonly<Record<TeamTaskStatus, readonly TeamTaskStatus[]>> = {
  pending: ["claimed", "cancelled"],
  claimed: ["in_progress", "completed", "failed", "cancelled", "needs_verification"],
  in_progress: ["completed", "failed", "cancelled", "needs_verification"],
  needs_verification: ["completed", "failed", "cancelled"],
  completed: [],
  failed: [],
  cancelled: []
};

export function transitionError(current: TeamTaskStatus, next: TeamTaskStatus): string | undefined {
  if (current === next) return undefined;
  if (!TASK_TRANSITIONS[current].includes(next)) {
    return `任务状态不允许从 '${current}' 变更为 '${next}'`;
  }
  return undefined;
}

export function beginTaskAttempt(task: TeamTask, assignee: string): string {
  const attemptId = randomUUID();
  task.attempt += 1;
  task.attemptId = attemptId;
  task.assignee = assignee;
  task.status = "claimed";
  task.error = undefined;
  task.runId = undefined;
  task.updatedAt = Date.now();
  return attemptId;
}

export function revokeTaskAttempt(
  task: TeamTask,
  nextStatus: TeamTaskStatus,
  nextAssignee?: string
): void {
  task.attemptId = undefined;
  task.runId = undefined;
  task.status = nextStatus;
  if (nextAssignee !== undefined) task.assignee = nextAssignee;
  task.updatedAt = Date.now();
}

export function verifyAttemptId(task: TeamTask, attemptId: string | undefined): void {
  if (!task.attemptId || !attemptId || task.attemptId !== attemptId) {
    throw new Error(
      `任务 '${task.id}' 的 attempt_id 已过期或不匹配（可能已被重派、暂停或取消），拒绝写入过期结果`
    );
  }
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, "utf8");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tmp, filePath);
      return;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "";
      if (RETRYABLE_RENAME_CODES.has(code) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      await writeFile(filePath, content, "utf8").catch(() => undefined);
      await rm(tmp, { force: true }).catch(() => undefined);
      return;
    }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isTeamTaskStatus(v: unknown): v is TeamTaskStatus {
  return (
    v === "pending" ||
    v === "claimed" ||
    v === "in_progress" ||
    v === "completed" ||
    v === "failed" ||
    v === "cancelled" ||
    v === "needs_verification"
  );
}

function isTeamState(v: unknown, expectedId: string): v is TeamState {
  if (!isRecord(v)) return false;
  return (
    v["id"] === expectedId &&
    typeof v["name"] === "string" &&
    typeof v["sessionId"] === "string" &&
    (v["status"] === "active" || v["status"] === "paused" || v["status"] === "completed" || v["status"] === "cancelled") &&
    typeof v["taskSeq"] === "number" &&
    Array.isArray(v["members"]) &&
    Array.isArray(v["tasks"]) &&
    (v["tasks"] as unknown[]).every(
      (t) => isRecord(t) && typeof t["id"] === "string" && typeof t["subject"] === "string" && isTeamTaskStatus(t["status"])
    )
  );
}

function isTeamMessage(v: unknown): v is TeamMessage {
  if (!isRecord(v)) return false;
  return (
    typeof v["id"] === "string" &&
    typeof v["from"] === "string" &&
    typeof v["to"] === "string" &&
    typeof v["content"] === "string" &&
    typeof v["createdAt"] === "number"
  );
}

export class TeamStore {
  private readonly rootDir: string;
  private readonly baseRel: string;
  private readonly maxMessagesPerInbox: number;
  private readonly teamsBySession = new Map<string, Map<string, TeamState>>();

  constructor(options: { rootDir: string; workspaceStateDir: string; maxMessagesPerInbox: number }) {
    this.rootDir = options.rootDir;
    this.baseRel = `${options.workspaceStateDir}/teams`;
    this.maxMessagesPerInbox = Math.max(20, options.maxMessagesPerInbox);
  }

  private async teamDir(sessionId: string, teamId: string): Promise<string> {
    return resolveSafeWritePath(this.rootDir, `${this.baseRel}/${sanitizeKey(sessionId)}/${sanitizeKey(teamId)}`);
  }

  private async teamFile(sessionId: string, teamId: string): Promise<string> {
    return join(await this.teamDir(sessionId, teamId), "team.json");
  }

  private async mailboxFile(sessionId: string, teamId: string): Promise<string> {
    return join(await this.teamDir(sessionId, teamId), "mailbox.jsonl");
  }

  private sessionMap(sessionId: string): Map<string, TeamState> {
    let map = this.teamsBySession.get(sessionId);
    if (!map) {
      map = new Map<string, TeamState>();
      this.teamsBySession.set(sessionId, map);
    }
    return map;
  }

  listCachedTeams(sessionId: string): TeamState[] {
    const map = this.teamsBySession.get(sessionId);
    return map ? [...map.values()] : [];
  }

  getCachedTeam(sessionId: string, teamId: string): TeamState | undefined {
    return this.teamsBySession.get(sessionId)?.get(teamId);
  }

  async saveTeam(state: TeamState): Promise<void> {
    state.updatedAt = Date.now();
    this.sessionMap(state.sessionId).set(state.id, state);
    const file = await this.teamFile(state.sessionId, state.id);
    await atomicWriteText(file, `${JSON.stringify(state, null, 2)}\n`);
  }

  async loadTeam(sessionId: string, teamId: string): Promise<TeamState | undefined> {
    const cached = this.getCachedTeam(sessionId, teamId);
    if (cached) return cached;
    try {
      const file = await this.teamFile(sessionId, teamId);
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!isTeamState(parsed, teamId)) return undefined;
      if (!Array.isArray(parsed.scopeRequests)) parsed.scopeRequests = [];
      this.sessionMap(sessionId).set(parsed.id, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  }

  async recoverSessionTeams(sessionId: string, activeRunIds: ReadonlySet<string>): Promise<TeamState[]> {
    const recovered: TeamState[] = [];
    let sessionDir: string;
    try {
      sessionDir = await resolveSafeWritePath(this.rootDir, `${this.baseRel}/${sanitizeKey(sessionId)}`);
    } catch {
      return recovered;
    }
    let entries;
    try {
      entries = await readdir(sessionDir, { withFileTypes: true });
    } catch {
      return recovered;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const teamId = entry.name;
      const team = await this.loadTeam(sessionId, teamId);
      if (!team) continue;
      let changed = false;
      for (const task of team.tasks) {
        if (task.status === "claimed" || task.status === "in_progress") {
          const stillActive = task.runId !== undefined && activeRunIds.has(task.runId);
          if (!stillActive) {
            revokeTaskAttempt(task, "needs_verification");
            task.error = "进程重启恢复：上次执行状态未知，请队长先核对工作区后再决定确认完成或重试";
            changed = true;
          }
        }
      }
      for (const member of team.members) {
        if (member.status === "working") {
          const hasActive = team.tasks.some(
            (t) => t.assignee === member.name && (t.status === "claimed" || t.status === "in_progress")
          );
          if (!hasActive) {
            member.status = "idle";
            member.activeTaskId = undefined;
            member.activeRunId = undefined;
            changed = true;
          }
        }
      }
      if (changed) {
        await this.saveTeam(team);
      }
      recovered.push(team);
    }
    return recovered;
  }

  async readMessages(sessionId: string, teamId: string): Promise<TeamMessage[]> {
    try {
      const file = await this.mailboxFile(sessionId, teamId);
      const raw = await readFile(file, "utf8");
      const out: TeamMessage[] = [];
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (isTeamMessage(parsed)) out.push(parsed);
        } catch {
          // 跳过损坏行，不让单条异常导致整个队列不可读
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  async appendMessage(
    sessionId: string,
    teamId: string,
    input: Omit<TeamMessage, "id" | "createdAt" | "status"> & { status?: TeamMessage["status"] | undefined }
  ): Promise<{ message: TeamMessage; deduplicated: boolean }> {
    return withTeamLock(`mailbox:${this.rootDir}:${sessionId}:${teamId}`, async () => {
      const messages = await this.readMessages(sessionId, teamId);
      if (input.dedupeKey) {
        const dup = messages.find(
          (m) => m.from === input.from && m.to === input.to && m.dedupeKey === input.dedupeKey
        );
        if (dup) {
          return { message: dup, deduplicated: true };
        }
      }
      const message: TeamMessage = {
        id: `msg-${randomUUID().slice(0, 8)}`,
        from: input.from,
        to: input.to,
        kind: input.kind,
        content: input.content,
        ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
        status: input.status ?? "queued",
        createdAt: Date.now()
      };
      messages.push(message);
      // 按收件人维持有界队列，淘汰最旧的已读/超限消息
      const trimmed: TeamMessage[] = [];
      const countByRecipient = new Map<string, number>();
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i]!;
        const count = countByRecipient.get(m.to) ?? 0;
        if (count < this.maxMessagesPerInbox) {
          countByRecipient.set(m.to, count + 1);
          trimmed.push(m);
        }
      }
      trimmed.reverse();
      const file = await this.mailboxFile(sessionId, teamId);
      await atomicWriteText(file, trimmed.map((m) => JSON.stringify(m)).join("\n") + "\n");
      return { message, deduplicated: false };
    });
  }

  async markMessagesStatus(
    sessionId: string,
    teamId: string,
    recipient: string,
    messageIds: readonly string[],
    status: TeamMessage["status"]
  ): Promise<void> {
    if (messageIds.length === 0) return;
    const target = new Set(messageIds);
    await withTeamLock(`mailbox:${this.rootDir}:${sessionId}:${teamId}`, async () => {
      const messages = await this.readMessages(sessionId, teamId);
      let changed = false;
      for (const m of messages) {
        if (m.to === recipient && target.has(m.id) && m.status !== status) {
          m.status = status;
          changed = true;
        }
      }
      if (!changed) return;
      const file = await this.mailboxFile(sessionId, teamId);
      await atomicWriteText(file, messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    });
  }

  clearMemory(): void {
    this.teamsBySession.clear();
  }
}
