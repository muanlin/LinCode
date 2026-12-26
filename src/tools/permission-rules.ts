/**
 * LinCode - 细粒度权限规则建议、匹配与工作区本地持久化
 *
 * 为审批弹窗生成最小权限范围建议（安全命令前缀、目录通配符、HTTP(S) 源前缀），
 * 并将项目级永久允许规则原子写入 `.lincode/permissions.local.json`。
 */

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { PermissionRuleProposal } from "../contracts/services.ts";
import { matchGlob } from "../core/glob-match.ts";
import { resolveSafeExistingPath, resolveSafeWritePath } from "../core/path-guard.ts";
import { atomicWriteTextFile } from "./atomic-write.ts";

export const PROPOSED_PERMISSIONS_FILENAME = "permissions.local.json";

const UNSAFE_CMD_META_RE = /[|;&><`$\r\n]/;

const BLOCKED_CMD_PREFIXES = new Set([
  "bash",
  "sh",
  "zsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "rm",
  "rmdir",
  "del",
  "rd",
  "unlink",
  "remove-item",
  "ri",
  "sudo",
  "su",
  "doas",
  "pkexec",
  "runas"
]);

const MULTI_SUBCOMMAND_CLIS = new Set([
  "npm",
  "npm.cmd",
  "pnpm",
  "pnpm.cmd",
  "yarn",
  "yarn.cmd",
  "npx",
  "npx.cmd",
  "git",
  "cargo",
  "go",
  "dotnet",
  "pytest",
  "python",
  "python3",
  "node",
  "tsc"
]);

function ruleKey(rule: PermissionRuleProposal): string {
  return JSON.stringify([rule.tool, rule.path ?? "", rule.command ?? "", rule.url ?? ""]);
}

export function proposePermissionRule(params: {
  toolName: string;
  args: Record<string, unknown>;
  requireExplicitConfirm?: boolean | undefined;
}): PermissionRuleProposal | undefined {
  if (params.requireExplicitConfirm === true) {
    return undefined;
  }

  if (params.toolName === "run_command") {
    const rawCmd = typeof params.args["command"] === "string" ? params.args["command"].trim() : "";
    if (!rawCmd || UNSAFE_CMD_META_RE.test(rawCmd)) {
      return undefined;
    }
    const tokens = rawCmd.split(/\s+/);
    const first = tokens[0];
    if (!first) {
      return undefined;
    }
    const firstLower = basename(first).toLowerCase();
    if (BLOCKED_CMD_PREFIXES.has(firstLower)) {
      return undefined;
    }
    const second = tokens[1];
    const prefix =
      MULTI_SUBCOMMAND_CLIS.has(firstLower) &&
      second !== undefined &&
      !/^[./\\]/.test(second) &&
      !second.includes("=")
        ? `${first} ${second}`
        : first;
    return {
      label: `允许命令前缀 '${prefix}'`,
      tool: "run_command",
      command: prefix
    };
  }

  if (params.toolName === "write_file" || params.toolName === "edit_file") {
    const rawPath =
      typeof params.args["path"] === "string"
        ? params.args["path"].trim().replace(/\\/g, "/").replace(/^\.\//, "")
        : "";
    if (!rawPath || rawPath.includes("..") || rawPath.startsWith("/") || rawPath.startsWith(".")) {
      return undefined;
    }
    const dir = rawPath.includes("/") ? rawPath.slice(0, rawPath.lastIndexOf("/")) : "";
    const glob = dir ? `${dir}/**` : "*";
    return {
      label: `允许 ${params.toolName} 写入 '${glob}'`,
      tool: params.toolName,
      path: glob
    };
  }

  if (params.toolName === "web_fetch") {
    const rawUrl = typeof params.args["url"] === "string" ? params.args["url"].trim() : "";
    if (!rawUrl) {
      return undefined;
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return undefined;
      }
      const prefix = `${parsed.origin}/`;
      return {
        label: `允许抓取站点 '${parsed.origin}'`,
        tool: "web_fetch",
        url: prefix
      };
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function matchesLearnedAllowRule(
  rule: PermissionRuleProposal,
  toolName: string,
  args: Record<string, unknown>
): boolean {
  if (rule.tool !== toolName) {
    return false;
  }
  if (rule.command !== undefined) {
    const cmd = typeof args["command"] === "string" ? args["command"].trim() : "";
    if (!cmd || UNSAFE_CMD_META_RE.test(cmd)) {
      return false;
    }
    if (
      cmd !== rule.command &&
      !cmd.startsWith(`${rule.command} `) &&
      !cmd.startsWith(`${rule.command}\t`)
    ) {
      return false;
    }
  }
  if (rule.path !== undefined) {
    const rawPaths: string[] = [];
    if (typeof args["path"] === "string" && args["path"].trim() !== "") {
      rawPaths.push(args["path"].trim().replace(/\\/g, "/").replace(/^\.\//, ""));
    }
    if (Array.isArray(args["paths"])) {
      for (const p of args["paths"]) {
        if (typeof p === "string" && p.trim() !== "") {
          rawPaths.push(p.trim().replace(/\\/g, "/").replace(/^\.\//, ""));
        }
      }
    }
    if (rawPaths.length === 0) {
      return false;
    }
    const matches = (p: string) =>
      process.platform === "win32"
        ? matchGlob(rule.path!.toLowerCase(), p.toLowerCase())
        : matchGlob(rule.path!, p);
    if (!rawPaths.every(matches)) {
      return false;
    }
  }
  if (rule.url !== undefined) {
    const url = typeof args["url"] === "string" ? args["url"].trim() : "";
    const bareOrigin = rule.url.endsWith("/") ? rule.url.slice(0, -1) : rule.url;
    if (!url || (!url.startsWith(rule.url) && url !== bareOrigin)) {
      return false;
    }
  }
  return true;
}

function parseStoredRule(raw: unknown): PermissionRuleProposal | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj["tool"] !== "string" || !obj["tool"].trim()) {
    return undefined;
  }
  const label = typeof obj["label"] === "string" && obj["label"].trim() ? obj["label"].trim() : obj["tool"].trim();
  const path = typeof obj["path"] === "string" && obj["path"].trim() ? obj["path"].trim() : undefined;
  const command =
    typeof obj["command"] === "string" && obj["command"].trim() ? obj["command"].trim() : undefined;
  const url = typeof obj["url"] === "string" && obj["url"].trim() ? obj["url"].trim() : undefined;
  if (path === undefined && command === undefined && url === undefined) {
    return undefined;
  }
  return {
    label,
    tool: obj["tool"].trim(),
    ...(path !== undefined ? { path } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(url !== undefined ? { url } : {})
  };
}

export function appendUniquePermissionRule(
  target: PermissionRuleProposal[],
  rule: PermissionRuleProposal
): boolean {
  const key = ruleKey(rule);
  if (target.some((item) => ruleKey(item) === key)) {
    return false;
  }
  target.push(rule);
  return true;
}

export async function loadProjectPermissionRules(
  rootDir: string,
  workspaceStateDir = ".lincode"
): Promise<PermissionRuleProposal[]> {
  try {
    const filePath = await resolveSafeExistingPath(
      rootDir,
      `${workspaceStateDir}/${PROPOSED_PERMISSIONS_FILENAME}`
    );
    const raw = await readFile(filePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    const list = (parsed as Record<string, unknown>)["allowRules"];
    if (!Array.isArray(list)) {
      return [];
    }
    const rules: PermissionRuleProposal[] = [];
    for (const item of list) {
      const rule = parseStoredRule(item);
      if (rule) {
        appendUniquePermissionRule(rules, rule);
      }
    }
    return rules;
  } catch {
    return [];
  }
}

export async function saveProjectPermissionRule(
  rootDir: string,
  rule: PermissionRuleProposal,
  workspaceStateDir = ".lincode"
): Promise<void> {
  const existing = await loadProjectPermissionRules(rootDir, workspaceStateDir);
  if (!appendUniquePermissionRule(existing, rule)) {
    return;
  }
  const filePath = await resolveSafeWritePath(
    rootDir,
    `${workspaceStateDir}/${PROPOSED_PERMISSIONS_FILENAME}`
  );
  await atomicWriteTextFile(
    filePath,
    `${JSON.stringify({ version: 1, allowRules: existing }, null, 2)}\n`,
    { rootDir, workspaceStateDir, createBackup: false }
  );
}
