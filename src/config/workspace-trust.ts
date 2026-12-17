/**
 * LinCode - 工作区首次信任确认 (workspace-trust)
 *
 * 工作区内的 `.lincode/plugins/*` 会被自动发现并在启动时直接执行，`.lincode/config.*`
 * 也能改变装配内容。在 clone 来的陌生仓库里运行 `lincode` 时，这等于「打开即执行任意代码」。
 *
 * 处理方式与编辑器的「工作区信任」一致：
 * 1. 工作区存在本地插件或工作区配置时，首次启动向用户确认是否信任；
 * 2. 信任记录保存在用户目录（默认 `~/.lincode/trusted-workspaces.json`），而不是工作区内，
 *    避免仓库通过提交标记文件绕过确认；
 * 3. 未信任时不加载本地插件，也不合并工作区配置，仅使用全局 / 预设配置。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

const TRUST_STORE_VERSION = 1;
/** 记录条数上限，超出时淘汰最早信任的工作区，避免文件无限增长 */
const MAX_TRUSTED_WORKSPACES = 500;

/** 启动时如何处理尚未信任的工作区 */
export type WorkspaceTrustMode =
  | "prompt"
  | "trust"
  | "never";

export interface WorkspaceTrustResolution {
  trusted: boolean;
  /** 本次启动是否弹出了信任确认 */
  prompted: boolean;
  /** 仅在弹出确认时有值 */
  items?: readonly string[] | undefined;
}

interface TrustStore {
  version: number;
  workspaces: Record<string, string>;
}

/** 解析信任记录文件路径（测试与受管环境可用 LINCODE_TRUST_STORE_PATH 覆盖） */
export function resolveTrustStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const override = env["LINCODE_TRUST_STORE_PATH"]?.trim();
  if (override) {
    return override;
  }
  const homeBase = env["LINCODE_HOME_DIR"]?.trim() || join(homedir(), ".lincode");
  return join(homeBase, "trusted-workspaces.json");
}

/** 信任记录以解析后的绝对路径为键；Windows 文件系统不区分大小写，统一小写 */
export function normalizeWorkspaceKey(workspaceDir: string): string {
  const abs = resolve(workspaceDir);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function loadTrustStore(storePath: string): TrustStore {
  if (!existsSync(storePath)) {
    return { version: TRUST_STORE_VERSION, workspaces: {} };
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(storePath, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { version: TRUST_STORE_VERSION, workspaces: {} };
    }
    const raw = (parsed as { workspaces?: unknown }).workspaces;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { version: TRUST_STORE_VERSION, workspaces: {} };
    }
    const workspaces: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string") {
        workspaces[key] = value;
      }
    }
    return { version: TRUST_STORE_VERSION, workspaces };
  } catch {
    // 记录文件损坏时按「尚无信任记录」处理，交由用户重新确认，而不是阻断启动
    return { version: TRUST_STORE_VERSION, workspaces: {} };
  }
}

export function isWorkspaceTrusted(
  workspaceDir: string,
  storePath: string = resolveTrustStorePath()
): boolean {
  const store = loadTrustStore(storePath);
  return typeof store.workspaces[normalizeWorkspaceKey(workspaceDir)] === "string";
}

/** 记录用户对当前工作区的信任；写入失败时静默降级为「仅本次信任」，由调用方继续启动 */
export function trustWorkspace(
  workspaceDir: string,
  storePath: string = resolveTrustStorePath(),
  now: Date = new Date()
): boolean {
  try {
    const store = loadTrustStore(storePath);
    store.workspaces[normalizeWorkspaceKey(workspaceDir)] = now.toISOString();

    const entries = Object.entries(store.workspaces)
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .slice(-MAX_TRUSTED_WORKSPACES);
    const next: TrustStore = { version: TRUST_STORE_VERSION, workspaces: Object.fromEntries(entries) };

    mkdirSync(dirname(storePath), { recursive: true });
    // 先写临时文件再重命名，避免写入中断留下半截 JSON
    const tempPath = `${storePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf-8");
    renameSync(tempPath, storePath);
    return true;
  } catch {
    return false;
  }
}

export function formatWorkspaceTrustNotice(items: readonly string[], workspaceDir: string): string {
  const listing = items.slice(0, 8).map((item) => `    - ${item}`).join("\n");
  const more = items.length > 8 ? `\n    - ...（另有 ${items.length - 8} 项）` : "";
  return [
    `当前工作区包含 LinCode 本地配置或插件：${workspaceDir}`,
    listing + more,
    "本地插件会在启动时以你的账号权限直接执行。请仅在确认来源可信后选择信任。",
    "信任此工作区？[y/N] "
  ].join("\n");
}

/** 在终端向用户确认是否信任当前工作区；只有明确输入 y / yes / 是 才视为信任 */
export async function promptForWorkspaceTrust(options: {
  workspaceDir: string;
  items: readonly string[];
  input?: Readable | undefined;
  output?: Writable | undefined;
}): Promise<boolean> {
  const output = options.output ?? process.stdout;
  const rl = createInterface({
    input: options.input ?? process.stdin,
    output
  });
  try {
    const answer = await new Promise<string>((resolveAnswer) => {
      // 输入流关闭（如管道结束）时按「未作答」处理，避免启动流程悬挂
      rl.once("close", () => resolveAnswer(""));
      rl.once("line", resolveAnswer);
      output.write(formatWorkspaceTrustNotice(options.items, options.workspaceDir));
    });
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes" || normalized === "是";
  } finally {
    rl.close();
  }
}

/**
 * 汇总决定本次启动是否信任工作区。
 * 非交互场景（无头单轮、管道输入）无法确认，一律按未信任处理，由调用方跳过本地内容。
 */
export async function resolveWorkspaceTrust(options: {
  workspaceDir: string;
  mode: WorkspaceTrustMode;
  /** 需要加载的本地内容描述（本地插件、工作区配置）；为空表示无需确认 */
  items: readonly string[];
  /** 是否可以弹出终端确认 */
  interactive: boolean;
  storePath?: string | undefined;
  prompt?: ((options: { workspaceDir: string; items: readonly string[] }) => Promise<boolean>) | undefined;
}): Promise<WorkspaceTrustResolution> {
  const prompt = options.prompt ?? promptForWorkspaceTrust;
  if (options.items.length === 0 || options.mode === "trust") {
    return { trusted: true, prompted: false };
  }
  if (isWorkspaceTrusted(options.workspaceDir, options.storePath ?? resolveTrustStorePath())) {
    return { trusted: true, prompted: false };
  }
  if (options.mode === "never" || !options.interactive) {
    return { trusted: false, prompted: false, items: options.items };
  }

  const accepted = await prompt({
    workspaceDir: options.workspaceDir,
    items: options.items
  });
  if (accepted) {
    trustWorkspace(options.workspaceDir, options.storePath ?? resolveTrustStorePath());
  }
  return { trusted: accepted, prompted: true, items: options.items };
}
