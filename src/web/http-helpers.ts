/**
 * LinCode Web API - 共享请求校验与 JSON 响应辅助函数
 */

import type { ServerResponse } from "node:http";
import type { ThinkingLevel } from "../contracts/model.ts";
import type { PermissionPolicyMode, RuntimeMode } from "../contracts/services.ts";
import { HttpError } from "./security.ts";

/** 与 storage 层会话 ID 规则保持一致的本地校验（避免导入存储实现） */
export const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function assertSessionId(raw: string): string {
  if (!SESSION_ID_PATTERN.test(raw)) {
    throw new HttpError(400, "非法的 sessionId，仅允许字母、数字、下划线与连字符");
  }
  return raw;
}

export function isRuntimeMode(value: unknown): value is RuntimeMode {
  return value === "plan" || value === "build";
}

export function isPermissionMode(value: unknown): value is PermissionPolicyMode {
  return value === "ask" || value === "auto-safe" || value === "allow-all" || value === "deny-all";
}

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return (
    value === "enabled" ||
    value === "disabled" ||
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "max"
  );
}

export function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  sendJsonText(res, statusCode, JSON.stringify(data));
}

export function sendJsonText(res: ServerResponse, statusCode: number, body: string): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY"
  });
  res.end(body);
}

export function requireService<T>(service: T | undefined, label: string): T {
  if (!service) {
    throw new HttpError(501, `当前未装配 '${label}' 服务`);
  }
  return service;
}
