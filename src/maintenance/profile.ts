/**
 * LinCode - 产品基线画像与数据分类路径映射
 *
 * 严格隔离不同产品（LinCode / LinEDA 等下游产品）的目录、原厂插件基线与默认配置，
 * 且只枚举应用明确自有数据，绝不扫描或删除用户工作区工程文件。
 */

import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { AppConfig } from "../config/app-config.ts";
import { resolveDesktopSessionsDir } from "../config/client-prefs.ts";
import { normalizeWorkspaceStateDir } from "../config/workspace-config.ts";
import { resolveLinCodePackageRoot } from "../core/package-root.ts";
import { APP_VERSION } from "../version.ts";
import { listRegularFilesSafe } from "./fs-safe.ts";
import type { DataCategoryId, MaintenanceProductProfile, StorageCategoryItem } from "./types.ts";

/** LinCode 自身核心/默认官方插件基线（下游产品应传入自身 factoryPluginIds） */
export const LINCODE_FACTORY_PLUGIN_IDS: readonly string[] = [
  "model-manager",
  "commands",
  "mode-manager",
  "task-plan",
  "approval-tui",
  "policy-mode",
  "tools",
  "tool-files-read",
  "tool-files-edit",
  "tool-files-write",
  "tool-files-delete",
  "tool-code-search",
  "tool-lsp",
  "tool-web",
  "sandbox-local",
  "tool-shell",
  "tool-question",
  "tool-document",
  "storage-jsonl",
  "session-manager",
  "context-basic",
  "context-nested-rules",
  "compaction-basic",
  "subagent",
  "task-clarifier",
  "agent-teams",
  "loop-guard",
  "agent-loop",
  "agent-instructions",
  "dialog-selector",
  "trajectory",
  "plugin-manager",
  "updater",
  "cli-tui",
  "web-ui"
];

export interface CreateProductProfileOptions {
  readonly productId?: string | undefined;
  readonly productName?: string | undefined;
  readonly productVersion?: string | undefined;
  readonly workspaceDir?: string | undefined;
  readonly applicationRootDir?: string | undefined;
  readonly workspaceStateDir?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly sessionsDir?: string | undefined;
  readonly backupsDir?: string | undefined;
  readonly factoryPluginIds?: readonly string[] | undefined;
  readonly factoryConfig?: AppConfig | undefined;
  readonly managedArtifactDirs?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export function createMaintenanceProductProfile(
  options: CreateProductProfileOptions = {}
): MaintenanceProductProfile {
  const env = options.env ?? process.env;
  const productId = (options.productId?.trim() || "lincode").toLowerCase();
  const productName = options.productName?.trim() || (productId === "lincode" ? "LinCode" : productId);
  const productVersion = options.productVersion?.trim() || APP_VERSION;
  const workspaceDir = resolve(options.workspaceDir ?? process.cwd());
  const applicationRootDir = resolve(
    options.applicationRootDir ?? resolveLinCodePackageRoot(import.meta.url)
  );
  const defaultStateDir = productId === "lincode" ? ".lincode" : `.${productId}`;
  const workspaceStateDir = normalizeWorkspaceStateDir(options.workspaceStateDir ?? defaultStateDir);

  const envHome = productId === "lincode" ? env["LINCODE_HOME_DIR"]?.trim() : undefined;
  const homeDir = resolve(
    options.homeDir?.trim() ||
      envHome ||
      join(homedir(), defaultStateDir)
  );

  const desktopSessions =
    productId === "lincode" ? resolveDesktopSessionsDir(env) : undefined;
  const sessionsDir = resolve(
    options.sessionsDir?.trim() ||
      desktopSessions ||
      join(workspaceDir, workspaceStateDir, "sessions")
  );

  const backupsDir = resolve(options.backupsDir?.trim() || join(homeDir, "backups"));
  const lockFilePath = join(homeDir, ".maintenance.lock");

  const factoryPluginIds = options.factoryPluginIds
    ? [...options.factoryPluginIds]
    : options.factoryConfig
      ? options.factoryConfig.plugins.map((p) => p.id)
      : [...LINCODE_FACTORY_PLUGIN_IDS];

  return {
    productId,
    productName,
    productVersion,
    frameworkVersion: APP_VERSION,
    workspaceStateDir,
    homeDir,
    workspaceDir,
    applicationRootDir,
    factoryPluginIds,
    ...(options.factoryConfig !== undefined ? { factoryConfig: options.factoryConfig } : {}),
    managedArtifactDirs: options.managedArtifactDirs
      ? [...options.managedArtifactDirs]
      : ["output/sessions"],
    sessionsDir,
    backupsDir,
    lockFilePath
  };
}

export const CATEGORY_METADATA: Readonly<
  Record<
    DataCategoryId,
    { label: string; description: string; defaultInBackup: boolean; cleanable: boolean }
  >
> = {
  config: {
    label: "配置与偏好",
    description: "模型配置、客户端偏好、工作区规则与产品覆盖配置（不含明文密钥）",
    defaultInBackup: true,
    cleanable: false
  },
  plugins: {
    label: "插件与状态",
    description: "工作区本地插件、自定义插件与插件启用开关状态",
    defaultInBackup: true,
    cleanable: true
  },
  sessions: {
    label: "会话与持久化",
    description: "历史对话记录、归档状态、任务简报与团队编排持久化状态",
    defaultInBackup: true,
    cleanable: true
  },
  artifacts: {
    label: "应用产物与附件",
    description: "会话导出产物、临时图片附件与回合回滚快照",
    defaultInBackup: true,
    cleanable: true
  },
  cache: {
    label: "日志与缓存",
    description: "后台命令日志、更新探测缓存与诊断日志（可安全清理）",
    defaultInBackup: false,
    cleanable: true
  }
};

async function collectSingleFile(
  scope: "home" | "workspace",
  rootDir: string,
  absPath: string
): Promise<StorageCategoryItem | undefined> {
  if (!existsSync(absPath)) return undefined;
  try {
    const lst = await lstat(absPath);
    if (!lst.isFile() || lst.isSymbolicLink()) return undefined;
    const relPath = relative(resolve(rootDir), resolve(absPath)).replace(/\\/g, "/");
    if (relPath.startsWith("..")) return undefined;
    return { scope, relPath, absPath: resolve(absPath), sizeBytes: lst.size, mtimeMs: lst.mtimeMs };
  } catch {
    return undefined;
  }
}

async function collectDirFiles(
  scope: "home" | "workspace",
  rootDir: string,
  dirPath: string
): Promise<StorageCategoryItem[]> {
  const files = await listRegularFilesSafe(rootDir, dirPath);
  return files.map((f) => ({ scope, ...f }));
}

/** 精确枚举某个分类下的所有应用自有文件；绝不包含 credentials.json 或工作区工程源码 */
export async function collectCategoryItems(
  profile: MaintenanceProductProfile,
  category: DataCategoryId
): Promise<StorageCategoryItem[]> {
  const items: StorageCategoryItem[] = [];
  const wsState = join(profile.workspaceDir, profile.workspaceStateDir);
  const addFile = async (scope: "home" | "workspace", absPath: string): Promise<void> => {
    const root = scope === "home" ? profile.homeDir : profile.workspaceDir;
    const item = await collectSingleFile(scope, root, absPath);
    if (item) items.push(item);
  };
  const addDir = async (scope: "home" | "workspace", dirPath: string): Promise<void> => {
    const root = scope === "home" ? profile.homeDir : profile.workspaceDir;
    items.push(...(await collectDirFiles(scope, root, dirPath)));
  };

  if (category === "config") {
    for (const name of ["models.json", "cli-prefs.json", "desktop-prefs.json", "trusted-workspaces.json"]) {
      await addFile("home", join(profile.homeDir, name));
    }
    for (const name of ["config.yaml", "config.yml", "config.json"]) {
      await addFile("workspace", join(wsState, name));
    }
    await addFile("workspace", join(wsState, "clarifier", "config.json"));
    await addDir("workspace", join(wsState, "rules"));
    await addDir("workspace", join(wsState, "commands"));
  } else if (category === "plugins") {
    await addFile("workspace", join(wsState, "plugins-state.json"));
    await addDir("workspace", join(wsState, "plugins"));
    await addDir("home", join(profile.homeDir, "plugins"));
  } else if (category === "sessions") {
    const sessionsInsideHome = !relative(resolve(profile.homeDir), resolve(profile.sessionsDir)).startsWith("..");
    if (sessionsInsideHome) {
      await addDir("home", profile.sessionsDir);
    } else {
      await addDir("workspace", profile.sessionsDir);
    }
    const clarifierFiles = await collectDirFiles("workspace", profile.workspaceDir, join(wsState, "clarifier"));
    for (const f of clarifierFiles) {
      if (!f.relPath.endsWith("/clarifier/config.json")) {
        items.push(f);
      }
    }
    await addDir("workspace", join(wsState, "teams"));
  } else if (category === "artifacts") {
    await addDir("workspace", join(wsState, "tmp-images"));
    await addDir("workspace", join(wsState, "snapshots"));
    for (const rel of profile.managedArtifactDirs) {
      await addDir("workspace", join(profile.workspaceDir, rel));
    }
  } else if (category === "cache") {
    await addDir("workspace", join(wsState, "jobs"));
    await addDir("workspace", join(wsState, "plugins-quarantine"));
    await addFile("home", join(profile.homeDir, "updater-cache.json"));
    await addDir("home", join(profile.homeDir, "logs"));
  }

  // 防御性过滤：普通分类严禁混入 credentials.json 与维护锁文件
  const seen = new Set<string>();
  return items.filter((item) => {
    const lower = item.relPath.toLowerCase();
    if (lower === "credentials.json" || lower.endsWith("/credentials.json")) return false;
    if (lower.endsWith(".maintenance.lock")) return false;
    const key = `${item.scope}:${item.relPath}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveProfileCredentialsPath(profile: MaintenanceProductProfile): string {
  return join(profile.homeDir, "credentials.json");
}
