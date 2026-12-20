/**
 * LinCode - 客户端偏好隔离存储（CLI vs Desktop）
 *
 * - 提供商目录（~/.lincode/models.json）与凭证（~/.lincode/credentials.json）在 CLI 与桌面端之间共享；
 * - 各客户端的默认选中模型、思考档位与权限档位分别持久化到：
 *   - CLI: ~/.lincode/cli-prefs.json
 *   - Desktop: ~/.lincode/desktop-prefs.json
 * - 桌面端会话默认持久化在用户目录 ~/.lincode/sessions（C 盘用户目录），卸载重装不丢失。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ActiveModelSelection, ThinkingLevel } from "../contracts/model.ts";
import type { PermissionPolicyMode, RuntimeMode } from "../contracts/services.ts";

export type ClientScope = "cli" | "desktop";

export interface ClientPrefsData {
  version: 1;
  activeModel?: ActiveModelSelection | undefined;
  defaultMode?: RuntimeMode | undefined;
  defaultPermission?: PermissionPolicyMode | undefined;
  archivedSessions?: Record<string, string[]> | undefined;
  leftSidebarWidth?: number | undefined;
  rightSidebarWidth?: number | undefined;
}

export interface ClientPrefsOptions {
  /** 显式指定偏好文件路径；false 表示仅内存态 */
  path?: string | false | undefined;
  scope?: ClientScope | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

const THINKING_LEVELS = new Set<ThinkingLevel>(["enabled", "disabled", "low", "medium", "high", "max"]);
const PERMISSION_MODES = new Set<PermissionPolicyMode>(["ask", "auto-safe", "allow-all", "deny-all"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 识别当前运行的客户端作用域（桌面端宿主或 CLI） */
export function resolveClientScope(
  env: Readonly<Record<string, string | undefined>> = process.env
): ClientScope {
  const explicit = env["LINCODE_CLIENT_SCOPE"]?.trim().toLowerCase();
  if (explicit === "desktop" || explicit === "cli") {
    return explicit;
  }
  return env["LINCODE_DESKTOP_HOST"] === "1" ? "desktop" : "cli";
}

/** 解析当前客户端偏好文件路径；测试环境默认返回 undefined（不污染宿主机） */
export function resolveClientPrefsPath(
  options: ClientPrefsOptions = {}
): string | undefined {
  if (options.path === false) {
    return undefined;
  }
  if (typeof options.path === "string" && options.path.trim() !== "") {
    return resolve(options.path.trim());
  }
  const env = options.env ?? process.env;
  const override = env["LINCODE_CLIENT_PREFS_PATH"]?.trim();
  if (override) {
    return resolve(override);
  }
  if (env["NODE_TEST_CONTEXT"] !== undefined) {
    return undefined;
  }
  const scope = options.scope ?? resolveClientScope(env);
  const fileName = scope === "desktop" ? "desktop-prefs.json" : "cli-prefs.json";
  const homeBase = env["LINCODE_HOME_DIR"]?.trim() || join(homedir(), ".lincode");
  return join(homeBase, fileName);
}

/** 解析桌面端持久化会话目录（默认 ~/.lincode/sessions，位于系统用户盘，卸载重装可保留） */
export function resolveDesktopSessionsDir(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const override = env["LINCODE_SESSIONS_DIR"]?.trim();
  if (override) {
    return resolve(override);
  }
  if (env["LINCODE_DESKTOP_HOST"] === "1" && env["NODE_TEST_CONTEXT"] === undefined) {
    const homeBase = env["LINCODE_HOME_DIR"]?.trim() || join(homedir(), ".lincode");
    return join(homeBase, "sessions");
  }
  return undefined;
}

function parseActiveModel(raw: unknown): ActiveModelSelection | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const providerId = raw["providerId"];
  const modelId = raw["modelId"];
  if (typeof providerId !== "string" || providerId.trim() === "" || typeof modelId !== "string" || modelId.trim() === "") {
    return undefined;
  }
  const thinkingRaw = raw["thinkingLevel"];
  let thinkingLevel: ThinkingLevel | null | undefined;
  if (thinkingRaw === null) {
    thinkingLevel = null;
  } else if (typeof thinkingRaw === "string" && THINKING_LEVELS.has(thinkingRaw as ThinkingLevel)) {
    thinkingLevel = thinkingRaw as ThinkingLevel;
  }
  return {
    providerId: providerId.trim(),
    modelId: modelId.trim(),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {})
  };
}

/** 读取客户端偏好（文件不存在或损坏时返回空偏好，不抛出异常） */
export function loadClientPrefs(options: ClientPrefsOptions = {}): ClientPrefsData {
  const filePath = resolveClientPrefsPath(options);
  if (!filePath || !existsSync(filePath)) {
    return { version: 1 };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!isPlainRecord(parsed)) {
      return { version: 1 };
    }
    const activeModel = parseActiveModel(parsed["activeModel"]);
    const defaultMode: RuntimeMode | undefined =
      parsed["defaultMode"] === "plan" || parsed["defaultMode"] === "build"
        ? parsed["defaultMode"]
        : undefined;
    const rawPerm = parsed["defaultPermission"];
    const defaultPermission: PermissionPolicyMode | undefined =
      typeof rawPerm === "string" && PERMISSION_MODES.has(rawPerm as PermissionPolicyMode)
        ? (rawPerm as PermissionPolicyMode)
        : undefined;
    let archivedSessions: Record<string, string[]> | undefined;
    if (isPlainRecord(parsed["archivedSessions"])) {
      const cleaned: Record<string, string[]> = {};
      for (const [scopeKey, val] of Object.entries(parsed["archivedSessions"])) {
        if (Array.isArray(val)) {
          cleaned[scopeKey] = val.filter((x): x is string => typeof x === "string" && x.trim() !== "");
        }
      }
      archivedSessions = cleaned;
    }
    const leftSidebarWidth =
      typeof parsed["leftSidebarWidth"] === "number" && Number.isFinite(parsed["leftSidebarWidth"])
        ? parsed["leftSidebarWidth"]
        : undefined;
    const rightSidebarWidth =
      typeof parsed["rightSidebarWidth"] === "number" && Number.isFinite(parsed["rightSidebarWidth"])
        ? parsed["rightSidebarWidth"]
        : undefined;
    return {
      version: 1,
      ...(activeModel ? { activeModel } : {}),
      ...(defaultMode ? { defaultMode } : {}),
      ...(defaultPermission ? { defaultPermission } : {}),
      ...(archivedSessions ? { archivedSessions } : {}),
      ...(leftSidebarWidth !== undefined ? { leftSidebarWidth } : {}),
      ...(rightSidebarWidth !== undefined ? { rightSidebarWidth } : {})
    };
  } catch {
    return { version: 1 };
  }
}

/** 以原子方式合并写入客户端偏好补丁 */
export function saveClientPrefsPatch(
  patch: Partial<Omit<ClientPrefsData, "version">>,
  options: ClientPrefsOptions = {}
): void {
  const filePath = resolveClientPrefsPath(options);
  if (!filePath) {
    return;
  }
  const current = loadClientPrefs({ path: filePath });
  const next: ClientPrefsData = {
    version: 1,
    ...(current.activeModel ? { activeModel: current.activeModel } : {}),
    ...(current.defaultMode ? { defaultMode: current.defaultMode } : {}),
    ...(current.defaultPermission ? { defaultPermission: current.defaultPermission } : {}),
    ...(current.archivedSessions ? { archivedSessions: current.archivedSessions } : {}),
    ...(current.leftSidebarWidth !== undefined ? { leftSidebarWidth: current.leftSidebarWidth } : {}),
    ...(current.rightSidebarWidth !== undefined ? { rightSidebarWidth: current.rightSidebarWidth } : {})
  };
  if ("activeModel" in patch) {
    if (patch.activeModel) {
      next.activeModel = patch.activeModel;
    } else {
      delete next.activeModel;
    }
  }
  if ("defaultMode" in patch) {
    if (patch.defaultMode) {
      next.defaultMode = patch.defaultMode;
    } else {
      delete next.defaultMode;
    }
  }
  if ("defaultPermission" in patch) {
    if (patch.defaultPermission) {
      next.defaultPermission = patch.defaultPermission;
    } else {
      delete next.defaultPermission;
    }
  }
  if ("archivedSessions" in patch) {
    if (patch.archivedSessions) {
      next.archivedSessions = patch.archivedSessions;
    } else {
      delete next.archivedSessions;
    }
  }
  if ("leftSidebarWidth" in patch) {
    if (typeof patch.leftSidebarWidth === "number" && Number.isFinite(patch.leftSidebarWidth)) {
      next.leftSidebarWidth = patch.leftSidebarWidth;
    } else {
      delete next.leftSidebarWidth;
    }
  }
  if ("rightSidebarWidth" in patch) {
    if (typeof patch.rightSidebarWidth === "number" && Number.isFinite(patch.rightSidebarWidth)) {
      next.rightSidebarWidth = patch.rightSidebarWidth;
    } else {
      delete next.rightSidebarWidth;
    }
  }
  const text = `${JSON.stringify(next, null, 2)}\n`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, filePath);
    } catch {
      writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
      try {
        unlinkSync(tmp);
      } catch {
        // 忽略临时文件清理失败
      }
    }
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
    if (code === "EPERM" || code === "EACCES" || code === "EROFS") {
      // 受控文件夹/只读目录限制时降级为仅内存生效，不阻断运行期模式与模型切换
      return;
    }
    throw err;
  }
}
