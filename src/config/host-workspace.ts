import { resolve } from "node:path";
import { resolveSafeWritePath } from "../core/path-guard.ts";
import type { PluginEntryConfig } from "./app-config.ts";
import { resolveDesktopSessionsDir } from "./client-prefs.ts";
import { normalizeWorkspaceStateDir } from "./workspace-config.ts";

const ROOT_PLUGINS = new Set([
  "agent-loop", "agent-memory", "agent-skills", "agent-teams", "policy-mode",
  "sandbox-local", "subagent-external", "task-clarifier",
  "tool-code-search", "tool-document", "tool-files-delete", "tool-files-edit",
  "tool-files-read", "tool-files-write", "tool-git", "tool-shell"
]);

export async function resolveWorkspaceStateDir(rootDir: string, name?: string): Promise<string> {
  return resolveSafeWritePath(rootDir, normalizeWorkspaceStateDir(name));
}

function asConfig(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
}

function configuredPath(raw: unknown, rootDir: string, fallback: string): string {
  return typeof raw === "string" && raw.trim() !== "" ? resolve(rootDir, raw) : fallback;
}

export function resolveSessionDir(raw: unknown, rootDir: string, stateDir: string): string {
  const configured = asConfig(raw)["dir"];
  if (typeof configured === "string" && configured.trim() !== "") {
    return resolve(rootDir, configured);
  }
  const desktopSessionsDir = resolveDesktopSessionsDir();
  if (desktopSessionsDir) {
    return desktopSessionsDir;
  }
  return resolve(stateDir, "sessions");
}

export function applyBuiltinWorkspace(
  entry: PluginEntryConfig, rootDir: string, stateDir: string, stateName: string, workspaceTrusted = true
): unknown {
  if (ROOT_PLUGINS.has(entry.id)) {
    const config = asConfig(entry.config);
    return {
      ...config,
      ...(entry.id === "agent-loop" && !workspaceTrusted ? { inheritLinCodeRules: false } : {}),
      rootDir: configuredPath(config["rootDir"], rootDir, rootDir),
      workspaceStateDir: stateName
    };
  }
  if (entry.id === "web-ui" || entry.id === "hooks") {
    const config = asConfig(entry.config);
    return {
      ...config,
      cwd: configuredPath(config["cwd"] ?? config["rootDir"], rootDir, rootDir),
      workspaceStateDir: stateName
    };
  }
  if (entry.id === "commands") {
    const config = asConfig(entry.config);
    return { ...config, workspaceDir: configuredPath(config["workspaceDir"], rootDir, rootDir), workspaceStateDir: stateName };
  }
  if (entry.id === "storage-jsonl") {
    return { ...asConfig(entry.config), dir: resolveSessionDir(entry.config, rootDir, stateDir) };
  }
  if (entry.id === "session-manager") {
    const config = asConfig(entry.config);
    return {
      ...config,
      rootDir,
      workspaceStateDir: stateName,
      exportDir: configuredPath(config["exportDir"], rootDir, resolve(rootDir, "output", "sessions")),
      ...(typeof config["dir"] === "string" && config["dir"].trim() !== "" ? { dir: resolve(rootDir, config["dir"]) } : {})
    };
  }
  return entry.config;
}

export async function constrainBuiltinWorkspace(rootDir: string, config: unknown): Promise<unknown> {
  if (typeof config !== "object" || config === null || Array.isArray(config)) return config;
  const normalized = asConfig(config);
  for (const field of ["rootDir", "cwd", "workspaceDir", "exportDir"]) {
    const value = normalized[field];
    if (typeof value === "string" && value.trim() !== "") {
      normalized[field] = await resolveSafeWritePath(rootDir, value);
    }
  }
  return normalized;
}
