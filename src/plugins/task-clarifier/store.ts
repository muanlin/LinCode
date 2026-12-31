/**
 * 提问引导插件 — 会话级持久化存储（按工作区与会话隔离）
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveSafeWritePath } from "../../core/path-guard.ts";
import type { ClarifierMode, ClarifierSessionPrefs, TaskBrief } from "../../contracts/services.ts";

export interface ClarifierSessionEntry extends ClarifierSessionPrefs {
  readonly sessionId: string;
  readonly brief?: TaskBrief | undefined;
  readonly briefHistory?: readonly TaskBrief[] | undefined;
  readonly updatedAt: string;
}

const MAX_BRIEF_HISTORY = 20;

const VALID_MODES = new Set<ClarifierMode>(["off", "manual", "smart"]);
const RETRYABLE_CODES = new Set(["EPERM", "EACCES", "EBUSY", "EEXIST", "ENOTEMPTY"]);

export function isClarifierMode(value: unknown): value is ClarifierMode {
  return typeof value === "string" && VALID_MODES.has(value as ClarifierMode);
}

function sanitizeSessionKey(sessionId: string): string {
  const cleaned = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  if (!cleaned) return `s-${createHash("sha256").update(sessionId).digest("hex").slice(0, 12)}`;
  if (cleaned !== sessionId) {
    return `${cleaned}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 8)}`;
  }
  return cleaned;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, content, "utf8");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(tmp, filePath);
      return;
    } catch (err: unknown) {
      const code = err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code) : "";
      if (RETRYABLE_CODES.has(code) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      await writeFile(filePath, content, "utf8").catch(() => undefined);
      await rm(tmp, { force: true }).catch(() => undefined);
      return;
    }
  }
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((s) => s.trim())
    : [];
}

function parseTaskBrief(raw: unknown): TaskBrief | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r["sessionId"] !== "string" ||
    typeof r["version"] !== "number" ||
    !Number.isInteger(r["version"]) ||
    r["version"] < 1 ||
    typeof r["originalRequest"] !== "string" ||
    typeof r["goal"] !== "string" ||
    typeof r["deliverable"] !== "string"
  ) {
    return undefined;
  }
  const source = r["source"] === "assumptions" || r["source"] === "drift" ? r["source"] : "answers";
  const answersRaw = Array.isArray(r["answers"]) ? r["answers"] : [];
  const answers = answersRaw
    .filter(
      (item): item is { question: string; answer: string } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as Record<string, unknown>)["question"] === "string" &&
        typeof (item as Record<string, unknown>)["answer"] === "string"
    )
    .map((item) => ({ question: item.question, answer: item.answer }));
  const lastDiffSummary = typeof r["lastDiffSummary"] === "string" ? r["lastDiffSummary"] : undefined;
  return {
    sessionId: r["sessionId"],
    version: r["version"],
    originalRequest: r["originalRequest"],
    goal: r["goal"],
    deliverable: r["deliverable"],
    scope: asStringArray(r["scope"]),
    constraints: asStringArray(r["constraints"]),
    acceptance: asStringArray(r["acceptance"]),
    outOfScope: asStringArray(r["outOfScope"]),
    assumptions: asStringArray(r["assumptions"]),
    answers,
    source,
    confirmedByUser: r["confirmedByUser"] === true,
    ...(lastDiffSummary !== undefined ? { lastDiffSummary } : {}),
    updatedAt: typeof r["updatedAt"] === "string" ? r["updatedAt"] : new Date().toISOString()
  };
}

export class ClarifierStore {
  private readonly rootDir: string;
  private readonly baseDirRel: string;
  private mode: ClarifierMode;
  private readonly sessions = new Map<string, ClarifierSessionEntry>();
  private writeQueue: Promise<void> = Promise.resolve();

  private enqueue(op: () => Promise<void>): void {
    this.writeQueue = this.writeQueue.then(op, op).catch(() => undefined);
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  constructor(options: { rootDir: string; workspaceStateDir: string; defaultMode: ClarifierMode }) {
    this.rootDir = options.rootDir;
    this.baseDirRel = `${options.workspaceStateDir}/clarifier`;
    this.mode = options.defaultMode;
  }

  private async configFilePath(): Promise<string> {
    return resolveSafeWritePath(this.rootDir, `${this.baseDirRel}/config.json`);
  }

  private async sessionFilePath(sessionId: string): Promise<string> {
    return resolveSafeWritePath(this.rootDir, `${this.baseDirRel}/${sanitizeSessionKey(sessionId)}.json`);
  }

  getMode(): ClarifierMode {
    return this.mode;
  }

  setMode(mode: ClarifierMode): ClarifierMode {
    this.mode = mode;
    this.enqueue(async () => {
      const file = await this.configFilePath();
      await atomicWriteJson(file, { mode });
    });
    return this.mode;
  }

  async loadConfig(): Promise<ClarifierMode> {
    try {
      const file = await this.configFilePath();
      const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (typeof raw === "object" && raw !== null && isClarifierMode((raw as Record<string, unknown>)["mode"])) {
        this.mode = (raw as Record<string, unknown>)["mode"] as ClarifierMode;
      }
    } catch {
      // 文件不存在或损坏时保留默认值
    }
    return this.mode;
  }

  getSession(sessionId: string): ClarifierSessionEntry {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    return {
      sessionId,
      skipClarify: false,
      onceArmed: false,
      intentHandled: false,
      updatedAt: new Date(0).toISOString()
    };
  }

  async loadSession(sessionId: string): Promise<ClarifierSessionEntry> {
    const cached = this.sessions.get(sessionId);
    if (cached) return cached;
    try {
      const file = await this.sessionFilePath(sessionId);
      const raw = JSON.parse(await readFile(file, "utf8")) as unknown;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const r = raw as Record<string, unknown>;
        const brief = parseTaskBrief(r["brief"]);
        const rawHistory = Array.isArray(r["briefHistory"]) ? r["briefHistory"] : [];
        const briefHistory = rawHistory
          .map((item) => parseTaskBrief(item))
          .filter((item): item is TaskBrief => item !== undefined)
          .slice(-MAX_BRIEF_HISTORY);
        const entry: ClarifierSessionEntry = {
          sessionId,
          skipClarify: r["skipClarify"] === true,
          onceArmed: r["onceArmed"] === true,
          intentHandled: r["intentHandled"] === true,
          ...(brief !== undefined ? { brief } : {}),
          ...(briefHistory.length > 0 ? { briefHistory } : {}),
          updatedAt: typeof r["updatedAt"] === "string" ? r["updatedAt"] : new Date().toISOString()
        };
        this.sessions.set(sessionId, entry);
        return entry;
      }
    } catch {
      // 忽略缺失或损坏文件，使用默认状态
    }
    return this.getSession(sessionId);
  }

  updateSession(
    sessionId: string,
    patch: Partial<{
      skipClarify: boolean;
      onceArmed: boolean;
      intentHandled: boolean;
      brief: TaskBrief | undefined;
    }>
  ): ClarifierSessionEntry {
    const current = this.getSession(sessionId);
    const hasBriefKey = Object.prototype.hasOwnProperty.call(patch, "brief");
    const nextBrief = hasBriefKey ? patch.brief : current.brief;
    let nextHistory = current.briefHistory;
    if (hasBriefKey) {
      if (nextBrief === undefined) {
        nextHistory = undefined;
      } else if (current.brief && current.brief.version !== nextBrief.version) {
        nextHistory = [...(current.briefHistory ?? []), current.brief].slice(-MAX_BRIEF_HISTORY);
      }
    }
    const next: ClarifierSessionEntry = {
      sessionId,
      skipClarify: patch.skipClarify ?? current.skipClarify,
      onceArmed: patch.onceArmed ?? current.onceArmed,
      intentHandled: patch.intentHandled ?? current.intentHandled,
      ...(nextBrief !== undefined ? { brief: nextBrief } : {}),
      ...(nextHistory && nextHistory.length > 0 ? { briefHistory: nextHistory } : {}),
      updatedAt: new Date().toISOString()
    };
    this.sessions.set(sessionId, next);
    this.enqueue(async () => {
      const file = await this.sessionFilePath(sessionId);
      await atomicWriteJson(file, next);
    });
    return next;
  }

  deleteSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.enqueue(async () => {
      const file = await this.sessionFilePath(sessionId);
      await rm(file, { force: true });
    });
  }

  clearMemory(): void {
    this.sessions.clear();
  }
}

export function normalizeSessionId(raw: string | undefined): string {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : "default";
}

export function safeDirJoin(base: string, child: string): string {
  return join(base, child);
}
