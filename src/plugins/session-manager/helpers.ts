/**
 * LinCode - session-manager 辅助格式化与校验函数
 */

import { randomBytes } from "node:crypto";
import type { ChatMessage } from "../../contracts/model.ts";
import { assertValidSessionId, SESSION_ID_PATTERN } from "../../storage/fork-helper.ts";

export { SESSION_ID_PATTERN };
export const validateSessionId = assertValidSessionId;

export function createUniqueSessionId(existingIds: ReadonlySet<string>): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  for (let i = 0; i < 8; i += 1) {
    const candidate = `ses_${stamp}_${randomBytes(3).toString("hex")}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }
  return `ses_${stamp}_${Date.now().toString(36)}`;
}

export function formatPreviewText(raw: string | undefined): string {
  if (!raw || raw.trim() === "") {
    return "(空会话)";
  }
  const singleLine = raw.replace(/\r?\n/g, " ").trim();
  return singleLine.length > 48 ? `${singleLine.slice(0, 45)}...` : singleLine;
}

export function buildPreview(messages: readonly ChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim() !== "");
  const target = firstUser ?? messages.find((m) => m.role !== "system" && m.content.trim() !== "");
  return formatPreviewText(target?.content);
}

export function formatAsJsonl(sessionId: string, messages: readonly ChatMessage[]): string {
  const now = new Date().toISOString();
  return (
    messages
      .map((message, idx) =>
        JSON.stringify({
          formatVersion: 1,
          sessionId,
          seq: idx + 1,
          timestamp: now,
          type: "message",
          message
        })
      )
      .join("\n") + (messages.length > 0 ? "\n" : "")
  );
}

export function makeSnippet(text: string, queryLower: string): string {
  const clean = text.replace(/\r?\n/g, " ").trim();
  const idx = clean.toLowerCase().indexOf(queryLower);
  if (idx === -1) {
    return clean.length > 64 ? `${clean.slice(0, 61)}...` : clean;
  }
  const start = Math.max(0, idx - 20);
  const end = Math.min(clean.length, idx + queryLower.length + 36);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < clean.length ? "..." : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}
