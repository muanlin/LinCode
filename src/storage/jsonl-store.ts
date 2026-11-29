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

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ChatMessage } from "../contracts/model.ts";

export const SESSION_FORMAT_VERSION = 1;

export interface SessionEvent {
  formatVersion: number;
  sessionId: string;
  seq: number;
  timestamp: string;
  type: "message";
  message: ChatMessage;
}

export interface RecoveryReport {
  messages: ChatMessage[];
  lastSeq: number;
  truncatedTail: boolean;
  unfinishedToolCallsRecovered: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function validateEvent(raw: unknown, expectedSessionId: string, expectedSeq: number): SessionEvent {
  if (!isRecord(raw)) {
    throw new Error("事件格式非法: 不是对象");
  }

  const formatVersion = raw["formatVersion"];
  if (typeof formatVersion !== "number" || formatVersion !== SESSION_FORMAT_VERSION) {
    throw new Error(
      `不支持或未知的事件格式版本: ${String(formatVersion)}（当前支持 v${SESSION_FORMAT_VERSION}）`
    );
  }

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
  if (type !== "message" || !isRecord(raw["message"])) {
    throw new Error(`事件类型或负载异常: type=${String(type)}`);
  }

  const msg = raw["message"];
  if (typeof msg["role"] !== "string" || typeof msg["content"] !== "string") {
    throw new Error("事件 message 缺少合法的 role 或 content");
  }

  return raw as unknown as SessionEvent;
}

/**
 * 若恢复的历史结尾存在未配对的 assistant toolCalls，补齐合成错误结果，绝不自动重放。
 */
function repairUnfinishedToolCalls(messages: ChatMessage[]): number {
  let repaired = 0;
  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && last.toolCalls && last.toolCalls.length > 0) {
    for (const tc of last.toolCalls) {
      messages.push({
        role: "tool",
        toolCallId: tc.id,
        content: "[恢复提示] 上次运行在工具调用完成前中断，执行效果未知（未自动重放）。"
      });
      repaired += 1;
    }
  }
  return repaired;
}

export class JsonlSessionStore {
  readonly sessionId: string;
  readonly filePath: string;
  private lastSeq = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dir: string, sessionId: string) {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
      throw new Error(`非法的 sessionId '${sessionId}'，仅允许字母、数字、下划线与连字符`);
    }
    this.sessionId = sessionId;
    this.filePath = resolve(dir, `${sessionId}.jsonl`);
  }

  async recover(): Promise<RecoveryReport> {
    let rawContent: string;
    try {
      rawContent = await readFile(this.filePath, "utf-8");
    } catch (err: unknown) {
      if (isNodeError(err) && err.code === "ENOENT") {
        this.lastSeq = 0;
        return {
          messages: [],
          lastSeq: 0,
          truncatedTail: false,
          unfinishedToolCallsRecovered: 0
        };
      }
      throw err;
    }

    const lines = rawContent.split(/\r?\n/);
    // 移除末尾因正常换行产生的空字符串
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    const messages: ChatMessage[] = [];
    let seq = 0;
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

      const event = validateEvent(parsed, this.sessionId, seq + 1);
      seq = event.seq;
      messages.push(event.message);
    }

    this.lastSeq = seq;
    const unfinishedToolCallsRecovered = repairUnfinishedToolCalls(messages);

    return {
      messages,
      lastSeq: this.lastSeq,
      truncatedTail,
      unfinishedToolCallsRecovered
    };
  }

  appendMessage(message: ChatMessage): Promise<void> {
    this.lastSeq += 1;
    const event: SessionEvent = {
      formatVersion: SESSION_FORMAT_VERSION,
      sessionId: this.sessionId,
      seq: this.lastSeq,
      timestamp: new Date().toISOString(),
      type: "message",
      message
    };
    const line = `${JSON.stringify(event)}\n`;

    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await appendFile(this.filePath, line, "utf-8");
    });

    return this.writeChain;
  }

  async clear(): Promise<void> {
    this.lastSeq = 0;
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, "", "utf-8");
    });
    await this.writeChain;
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}
