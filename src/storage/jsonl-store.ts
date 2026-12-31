/**
 * LinCode - P6-1 & P6-2 JSONL 会话事件存储与崩溃恢复
 *
 * 规则：
 * 1. 每条事件携带 formatVersion、sessionId、单调递增 seq、timestamp、type；
 * 2. 单写者串行追加写入；
 * 3. 恢复时：
 *    - 尾部半行（最后一行 JSON 不完整）忽略并保留此前有效历史；
 *    - 中间行损坏、seq 乱序或未知更高 formatVersion 直接拒绝；
 *    - 存在未完成的工具调用时注入“效果未知（未自动重放）”的合成结果，绝不重放副作用工具。
 */

import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";
import type { SessionEvent, SessionTimelineEvent, SessionTurnEndEvent } from "../contracts/services/core.ts";
import { resolveSafeExistingPath } from "../core/path-guard.ts";
import { builtinSessionEventMigrator } from "./session-migrations.ts";

export type { SessionEvent } from "../contracts/services/core.ts";

export const SESSION_FORMAT_VERSION = 1;

export interface RecoveryReport {
  messages: ChatMessage[];
  lastSeq: number;
  truncatedTail: boolean;
  unfinishedToolCallsRecovered: number;
  /** 最后一个有效事件的时间戳，供崩溃恢复补齐合成结果时沿用而不漂移排序时间 */
  lastTimestamp?: string | undefined;
}

export interface JsonlSessionFileSummary {
  readonly messageCount: number;
  readonly firstUserContent?: string | undefined;
  readonly firstNonSystemContent?: string | undefined;
  readonly lastTimestamp?: string | undefined;
}

/**
 * 轻量扫描 JSONL 会话文件以提取消息数与预览摘要（供会话列表高速加载）：
 * 不构造完整 ChatMessage[] 或保留大体积消息/parts，仅校验信封与序号连续性，
 * 容忍尾部半行，并计入未完成 toolCalls 的合成修复数量。
 */
export async function summarizeJsonlSessionFile(
  filePath: string,
  expectedSessionId: string
): Promise<JsonlSessionFileSummary | undefined> {
  let rawContent: string;
  try {
    rawContent = await readFile(filePath, "utf-8");
  } catch (err: unknown) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return undefined;
    }
    throw err;
  }

  const lines = rawContent.split(/\r?\n/);
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let validEventCount = 0;
  let messageCount = 0;
  let firstUserContent: string | undefined;
  let firstNonSystemContent: string | undefined;
  let lastTimestamp: string | undefined;
  let pendingToolCallIds: Set<string> | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const isLastLine = i === lines.length - 1;

    if (line.trim() === "") {
      if (isLastLine) {
        continue;
      }
      throw new Error(`第 ${i + 1} 行为空行，JSONL 中间损坏`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (isLastLine) {
        break;
      }
      throw new Error(`第 ${i + 1} 行 JSON 损坏，拒绝继续加载`);
    }

    if (!isRecord(parsed)) {
      throw new Error("事件格式非法: 不是对象");
    }
    const formatVersion = parsed["formatVersion"];
    if (
      typeof formatVersion !== "number" ||
      !Number.isInteger(formatVersion) ||
      formatVersion < 1 ||
      formatVersion > SESSION_FORMAT_VERSION
    ) {
      throw new Error(`不支持或未知的事件格式版本: ${String(formatVersion)}（当前支持 v${SESSION_FORMAT_VERSION}）`);
    }
    if (parsed["sessionId"] !== expectedSessionId) {
      throw new Error(`会话 ID 不匹配: 期望 '${expectedSessionId}'，实际 '${String(parsed["sessionId"])}'`);
    }
    const expectedSeq = validEventCount + 1;
    if (typeof parsed["seq"] !== "number" || parsed["seq"] !== expectedSeq) {
      throw new Error(`事件序号不连续: 期望 seq=${expectedSeq}，实际 seq=${String(parsed["seq"])}`);
    }
    if (typeof parsed["timestamp"] !== "string") {
      throw new Error("事件缺少 timestamp 字符串");
    }
    lastTimestamp = parsed["timestamp"];

    const type = parsed["type"];
    if (type === "turn_end") {
      validEventCount += 1;
      continue;
    }
    if (type !== "message" || !isRecord(parsed["message"])) {
      throw new Error(`事件类型或负载异常: type=${String(type)}`);
    }

    const msg = parsed["message"];
    const role = msg["role"];
    const content = msg["content"];
    if (typeof role !== "string" || typeof content !== "string") {
      throw new Error("事件 message 缺少合法的 role 或 content");
    }

    validEventCount += 1;
    messageCount += 1;

    if (content.trim() !== "") {
      if (firstUserContent === undefined && role === "user") {
        firstUserContent = content.slice(0, 200);
      }
      if (firstNonSystemContent === undefined && role !== "system") {
        firstNonSystemContent = content.slice(0, 200);
      }
    }

    if (role === "assistant" && Array.isArray(msg["toolCalls"]) && msg["toolCalls"].length > 0) {
      const ids = new Set<string>();
      for (const tc of msg["toolCalls"]) {
        if (isRecord(tc) && typeof tc["id"] === "string") {
          ids.add(tc["id"]);
        }
      }
      pendingToolCallIds = ids.size > 0 ? ids : undefined;
    } else if (role === "tool") {
      if (pendingToolCallIds && typeof msg["toolCallId"] === "string") {
        pendingToolCallIds.delete(msg["toolCallId"]);
      }
    } else {
      pendingToolCallIds = undefined;
    }
  }

  messageCount += pendingToolCallIds?.size ?? 0;
  if (messageCount === 0) {
    return undefined;
  }
  return {
    messageCount,
    ...(firstUserContent !== undefined ? { firstUserContent } : {}),
    ...(firstNonSystemContent !== undefined ? { firstNonSystemContent } : {}),
    ...(lastTimestamp !== undefined ? { lastTimestamp } : {})
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function validateEvent(rawInput: unknown, expectedSessionId: string, expectedSeq: number): SessionTimelineEvent {
  if (!isRecord(rawInput)) {
    throw new Error("事件格式非法: 不是对象");
  }

  // 旧版本事件先按迁移链升级，再按当前版本的结构校验
  let raw = rawInput;

  const formatVersion = raw["formatVersion"];
  if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion) || formatVersion < 1) {
    throw new Error(`不支持或未知的事件格式版本: ${String(formatVersion)}（当前支持 v${SESSION_FORMAT_VERSION}）`);
  }
  // 旧版本事件按迁移链逐版升级后再校验；更高版本无法读取
  raw = formatVersion === SESSION_FORMAT_VERSION
    ? raw
    : builtinSessionEventMigrator.migrateTo(raw, formatVersion, SESSION_FORMAT_VERSION);

  const sessionId = raw["sessionId"];
  if (sessionId !== expectedSessionId) {
    throw new Error(`会话 ID 不匹配: 期望 '${expectedSessionId}'，实际 '${String(sessionId)}'`);
  }

  const seq = raw["seq"];
  if (typeof seq !== "number" || seq !== expectedSeq) {
    throw new Error(`事件序号不连续: 期望 seq=${expectedSeq}，实际 seq=${String(seq)}`);
  }

  const timestamp = raw["timestamp"];
  if (typeof timestamp !== "string") {
    throw new Error("事件缺少 timestamp 字符串");
  }

  const type = raw["type"];
  if (type === "turn_end") {
    if (
      typeof raw["modelId"] !== "string" ||
      !["completed", "budget_exhausted", "partial", "blocked", "cancelled", "error"].includes(String(raw["status"])) ||
      (raw["endReason"] !== undefined && typeof raw["endReason"] !== "string") ||
      !isRecord(raw["time"]) || typeof raw["time"]["start"] !== "number" || typeof raw["time"]["end"] !== "number"
    ) {
      throw new Error("事件 turn_end 负载格式非法");
    }
    return raw as unknown as SessionTimelineEvent;
  }
  if (type !== "message" || !isRecord(raw["message"])) {
    throw new Error(`事件类型或负载异常: type=${String(type)}`);
  }

  const msg = raw["message"];
  if (typeof msg["role"] !== "string" || typeof msg["content"] !== "string") {
    throw new Error("事件 message 缺少合法的 role 或 content");
  }
  if (msg["parts"] !== undefined) {
    if (
      !Array.isArray(msg["parts"]) ||
      !msg["parts"].every(
        (p) =>
          isRecord(p) &&
          (p["type"] === "text" || p["type"] === "image" || p["type"] === "file")
      )
    ) {
      throw new Error("事件 message.parts 格式非法");
    }
  }
  // 会话分析元数据为可选字段，读取时校验已提供的值。
  if (
    msg["phase"] !== undefined &&
    msg["phase"] !== "commentary" &&
    msg["phase"] !== "final_answer"
  ) {
    throw new Error("事件 message.phase 格式非法");
  }
  if (msg["reasoningContent"] !== undefined && typeof msg["reasoningContent"] !== "string") {
    throw new Error("事件 message.reasoningContent 必须是字符串");
  }
  if (msg["modelId"] !== undefined && typeof msg["modelId"] !== "string") {
    throw new Error("事件 message.modelId 必须是字符串");
  }
  if (
    msg["finishReason"] !== undefined &&
    msg["finishReason"] !== "stop" &&
    msg["finishReason"] !== "length" &&
    msg["finishReason"] !== "tool_calls" &&
    msg["finishReason"] !== "unknown"
  ) {
    throw new Error("事件 message.finishReason 格式非法");
  }
  if (msg["toolName"] !== undefined && typeof msg["toolName"] !== "string") {
    throw new Error("事件 message.toolName 必须是字符串");
  }
  if (
    msg["toolOutputReference"] !== undefined &&
    typeof msg["toolOutputReference"] !== "string"
  ) {
    throw new Error("事件 message.toolOutputReference 必须是字符串");
  }
  if (msg["subagentUsage"] !== undefined) {
    const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (msg["role"] !== "tool" || !Array.isArray(msg["subagentUsage"]) ||
        !msg["subagentUsage"].every((r: unknown) => {
          if (!isRecord(r)) return false;
          const u = r["usage"];
          return ["runId", "role", "backend", "startedAt"].every(k => typeof r[k] === "string") &&
            ["parentRunId", "finishedAt"].every(k => r[k] === undefined || typeof r[k] === "string") &&
            ["needsRevision", "tokensPartial"].every(k => r[k] === undefined || typeof r[k] === "boolean") &&
            ["completed", "failed", "cancelled", "budget_exhausted"].includes(String(r["status"])) &&
            count(r["steps"]) && count(r["toolCallsExecuted"]) &&
            (r["progressTokens"] === undefined || count(r["progressTokens"])) &&
            (u === undefined || (isRecord(u) && count(u["promptTokens"]) && count(u["completionTokens"]) &&
              count(u["totalTokens"]) && (u["cachedPromptTokens"] === undefined || count(u["cachedPromptTokens"]))));
        })) throw new Error("事件 message.subagentUsage 格式非法");
  }
  if (msg["toolExecuted"] !== undefined && typeof msg["toolExecuted"] !== "boolean") {
    throw new Error("事件 message.toolExecuted 格式非法");
  }
  if (
    msg["toolStatus"] !== undefined &&
    msg["toolStatus"] !== "completed" &&
    msg["toolStatus"] !== "error" &&
    msg["toolStatus"] !== "cancelled"
  ) {
    throw new Error("事件 message.toolStatus 格式非法");
  }
  if (msg["toolOutcome"] !== undefined) {
    const outcome = msg["toolOutcome"];
    if (
      !isRecord(outcome) ||
      outcome["version"] !== 1 ||
      (outcome["stateChanged"] !== undefined && typeof outcome["stateChanged"] !== "boolean") ||
      !["transport", "policy", "execution", "business"].includes(String(outcome["category"])) ||
      !["succeeded", "failed", "unknown"].includes(String(outcome["status"])) ||
      !["safe", "correct-input", "approval-required", "verify-first", "do-not-replay"].includes(
        String(outcome["retryAdvice"])
      ) ||
      (outcome["message"] !== undefined && typeof outcome["message"] !== "string")
    ) {
      throw new Error("事件 message.toolOutcome 格式非法");
    }
  }
  if (msg["time"] !== undefined) {
    const t = msg["time"];
    if (!isRecord(t) || typeof t["start"] !== "number" || typeof t["end"] !== "number") {
      throw new Error("事件 message.time 必须包含数值 start/end");
    }
  }

  return raw as unknown as SessionTimelineEvent;
}

/**
 * 若恢复的历史结尾存在未配对的 assistant toolCalls，补齐合成错误结果，绝不自动重放。
 *
 * 崩溃可能发生在同一批工具调用执行到一半时，此时历史以部分 tool 结果结尾。
 * 因此需要找到最后一条带 toolCalls 的 assistant，并以其后已有的 toolCallId 为基准补齐缺失项。
 * 若该 assistant 之后已经出现非 tool 消息，说明历史已经继续推进，不再回填，避免破坏正常顺序。
 */
function repairUnfinishedToolCalls(messages: ChatMessage[]): number {
  let assistantIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate && candidate.role === "assistant" && candidate.toolCalls && candidate.toolCalls.length > 0) {
      assistantIndex = i;
      break;
    }
  }
  if (assistantIndex === -1) {
    return 0;
  }

  const tail = messages.slice(assistantIndex + 1);
  if (tail.some((message) => message.role !== "tool")) {
    return 0;
  }

  const answered = new Set<string>();
  for (const message of tail) {
    if (message.toolCallId) {
      answered.add(message.toolCallId);
    }
  }

  let repaired = 0;
  for (const tc of messages[assistantIndex]!.toolCalls ?? []) {
    if (answered.has(tc.id)) {
      continue;
    }
    messages.push({
      role: "tool",
      toolCallId: tc.id,
      toolName: tc.name,
      toolStatus: "error",
      content: "[恢复提示] 上次运行在工具调用完成前中断，执行效果未知（未自动重放）。"
    });
    answered.add(tc.id);
    repaired += 1;
  }
  return repaired;
}

export class JsonlSessionStore {
  readonly sessionId: string;
  readonly filePath: string;
  private lastSeq = 0;
  private writeChain: Promise<void> = Promise.resolve();
  /** recover() 发现尾部半行时，在下一次写入前先把文件截断到最后一个完整事件。 */
  private pendingTruncateContent: string | undefined;
  private needsNewline = false;

  constructor(dir: string, sessionId: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      throw new Error(`非法的 sessionId '${sessionId}'，仅允许字母、数字、下划线与连字符`);
    }
    this.sessionId = sessionId;
    this.filePath = resolve(dir, `${sessionId}.jsonl`);
  }

  private async readLog(forExport = false) {
    let rawContent: string;
    try {
      const path = forExport ? await resolveSafeExistingPath(dirname(this.filePath), this.filePath) : this.filePath;
      rawContent = await readFile(path, "utf-8");
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        return undefined;
      }
      throw err;
    }

    const lines = rawContent.split(/\r?\n/);
    // 移除末尾因正常换行产生的空字符串
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const events: SessionTimelineEvent[] = [];
    const validLines: string[] = [];
    let truncatedTail = false;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const isLastLine = i === lines.length - 1;

      if (line.trim() === "") {
        if (isLastLine) {
          continue;
        }
        throw new Error(`第 ${i + 1} 行为空行，JSONL 中间损坏`);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (isLastLine) {
          truncatedTail = true;
          break;
        }
        throw new Error(`第 ${i + 1} 行 JSON 损坏，拒绝继续加载`);
      }

      const event = validateEvent(parsed, this.sessionId, events.length + 1);
      events.push(event);
      validLines.push(line);
    }

    return {
      events,
      truncatedTail,
      validLines,
      endsWithoutNewline: rawContent.length > 0 && !rawContent.endsWith("\n")
    };
  }

  async readEvents(): Promise<SessionEvent[] | undefined> {
    return (await this.readTimelineEvents())?.filter((event) => event.type === "message");
  }

  async readTimelineEvents(): Promise<SessionTimelineEvent[] | undefined> {
    return (await this.readLog(true))?.events;
  }

  async recover(): Promise<RecoveryReport> {
    const log = await this.readLog();
    const messages = log?.events.flatMap((event) => event.type === "message" ? [event.message] : []) ?? [];
    const truncatedTail = log?.truncatedTail ?? false;
    this.lastSeq = log?.events.length ?? 0;
    this.needsNewline = !truncatedTail && (log?.endsWithoutNewline ?? false);
    this.pendingTruncateContent = log?.truncatedTail
      ? log.validLines.length > 0
        ? `${log.validLines.join("\n")}\n`
        : ""
      : undefined;
    const unfinishedToolCallsRecovered = repairUnfinishedToolCalls(messages);

    const lastTimestamp = log?.events.at(-1)?.timestamp;

    return {
      messages,
      lastSeq: this.lastSeq,
      truncatedTail,
      unfinishedToolCallsRecovered,
      ...(lastTimestamp !== undefined ? { lastTimestamp } : {})
    };
  }

  appendMessage(message: ChatMessage, timestamp?: string): Promise<void> {
    return this.appendEvent({ type: "message", message }, timestamp);
  }

  appendTurnEnd(event: Omit<SessionTurnEndEvent, "formatVersion" | "sessionId" | "seq" | "timestamp">): Promise<void> {
    return this.appendEvent(event);
  }

  private appendEvent(
    payload:
      | { type: "message"; message: ChatMessage }
      | Omit<SessionTurnEndEvent, "formatVersion" | "sessionId" | "seq" | "timestamp">,
    timestamp?: string
  ): Promise<void> {
    // 序号与事件在写入队列内分配，确保失败时不会留下空洞。
    const write = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      if (this.pendingTruncateContent !== undefined) {
        await writeFile(this.filePath, this.pendingTruncateContent, "utf-8");
        this.pendingTruncateContent = undefined;
      }
      const nextSeq = this.lastSeq + 1;
      const event: SessionTimelineEvent = {
        formatVersion: SESSION_FORMAT_VERSION,
        sessionId: this.sessionId,
        seq: nextSeq,
        timestamp: timestamp ?? new Date().toISOString(),
        ...payload
      };
      const separator = this.needsNewline ? "\n" : "";
      await appendFile(this.filePath, `${separator}${JSON.stringify(event)}\n`, "utf-8");
      this.needsNewline = false;
      this.lastSeq = nextSeq;
    });

    // 单个写入失败不能让后续写入永久卡死；调用方仍会从 write 收到原始错误。
    this.writeChain = write.then(
      () => undefined,
      () => undefined
    );
    return write;
  }

  async clear(): Promise<void> {
    const write = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, "", "utf-8");
      this.pendingTruncateContent = undefined;
      this.needsNewline = false;
      this.lastSeq = 0;
    });
    this.writeChain = write.then(
      () => undefined,
      () => undefined
    );
    await write;
  }

  async flush(): Promise<void> {
    // 只等待队列排空；历史写入错误已由 appendMessage/clear 的调用方处理。
    await this.writeChain;
  }
}

const VALID_JSONL_SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/** 从 JSONL 会话目录选取最近修改的有效非空会话 ID（供 `--continue` / `-c` 使用） */
export async function findLatestSessionId(dir: string): Promise<string | undefined> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  let latest: { id: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
      continue;
    }
    const id = entry.name.slice(0, -".jsonl".length);
    if (!VALID_JSONL_SESSION_ID.test(id)) {
      continue;
    }
    try {
      const info = await stat(join(dir, entry.name));
      if (info.size <= 0) {
        continue;
      }
      if (
        !latest ||
        info.mtimeMs > latest.mtimeMs ||
        (info.mtimeMs === latest.mtimeMs && id.localeCompare(latest.id) > 0)
      ) {
        latest = { id, mtimeMs: info.mtimeMs };
      }
    } catch {
      continue;
    }
  }
  return latest?.id;
}
