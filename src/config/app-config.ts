/**
 * LinCode - 应用配置解析与运行时校验 (JSON + YAML)
 */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { PluginPermissionTier } from "../contracts/services.ts";
import { parseYaml } from "./yaml-parser.ts";

export interface PluginEntryConfig {
  id: string;
  enabled?: boolean | undefined;
  modulePath?: string | undefined;
  packageName?: string | undefined;
  subpath?: string | undefined;
  permissionTier?: PluginPermissionTier | undefined;
  config?: unknown;
}

export interface PluginRegistryConfig {
  /** 声明式插件市场清单文件路径列表（相对于 rootDir，支持 .json/.yaml/.yml） */
  manifests?: string[] | undefined;
  /** 允许加载的 npm 包名白名单；省略时允许配置文件中显式列出的包 */
  allowedPackages?: string[] | undefined;
  /** 允许加载的外部包最高权限等级（默认 "full"，设为 "readonly" 可严格限制） */
  maxPermissionTier?: PluginPermissionTier | undefined;
}

export interface AutoDiscoverConfig {
  /** 是否启用本地插件目录扫描（默认 true） */
  enabled?: boolean | undefined;
  /** 扫描目录列表（相对于 rootDir，默认 [".lincode/plugins"]） */
  dirs?: string[] | undefined;
  /** 默认禁用的自动发现插件 ID 列表 */
  disabled?: string[] | undefined;
}

export interface AppConfig {
  plugins: PluginEntryConfig[];
  autoDiscover?: AutoDiscoverConfig | undefined;
  registry?: PluginRegistryConfig | undefined;
}

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VALID_PERMISSION_TIERS = new Set<PluginPermissionTier>([
  "readonly",
  "workspace-write",
  "exec",
  "network",
  "full"
]);

export function assertValidNpmPackageName(packageName: string): void {
  if (
    !NPM_PACKAGE_NAME_RE.test(packageName) ||
    packageName.includes("..") ||
    packageName.startsWith("file:") ||
    packageName.startsWith("http:") ||
    packageName.startsWith("https:")
  ) {
    throw new Error(`非法 npm 插件包名: '${packageName}'`);
  }
}

function validatePermissionTier(raw: unknown, fieldName: string): PluginPermissionTier | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== "string" || !VALID_PERMISSION_TIERS.has(raw as PluginPermissionTier)) {
    throw new Error(
      `配置格式非法: ${fieldName} 必须是 readonly | workspace-write | exec | network | full`
    );
  }
  return raw as PluginPermissionTier;
}

function validateRegistryConfig(raw: unknown): PluginRegistryConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("配置格式非法: registry 必须是对象");
  }
  const obj = raw as Record<string, unknown>;
  let manifests: string[] | undefined;
  if (obj["manifests"] !== undefined) {
    if (
      !Array.isArray(obj["manifests"]) ||
      !obj["manifests"].every((m) => typeof m === "string" && m.trim() !== "")
    ) {
      throw new Error("配置格式非法: registry.manifests 必须是非空字符串数组");
    }
    manifests = obj["manifests"].map((m) => m.trim());
  }

  let allowedPackages: string[] | undefined;
  if (obj["allowedPackages"] !== undefined) {
    if (
      !Array.isArray(obj["allowedPackages"]) ||
      !obj["allowedPackages"].every((p) => typeof p === "string" && p.trim() !== "")
    ) {
      throw new Error("配置格式非法: registry.allowedPackages 必须是非空字符串数组");
    }
    allowedPackages = obj["allowedPackages"].map((p) => {
      const trimmed = p.trim();
      assertValidNpmPackageName(trimmed);
      return trimmed;
    });
  }

  const maxPermissionTier = validatePermissionTier(
    obj["maxPermissionTier"],
    "registry.maxPermissionTier"
  );

  return { manifests, allowedPackages, maxPermissionTier };
}

function validateAutoDiscoverConfig(raw: unknown): AutoDiscoverConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("配置格式非法: autoDiscover 必须是对象");
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj["enabled"];
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error("配置格式非法: autoDiscover.enabled 必须是布尔值");
  }

  let dirs: string[] | undefined;
  if (obj["dirs"] !== undefined) {
    if (!Array.isArray(obj["dirs"]) || !obj["dirs"].every((d) => typeof d === "string" && d.trim() !== "")) {
      throw new Error("配置格式非法: autoDiscover.dirs 必须是非空字符串数组");
    }
    dirs = obj["dirs"].map((d) => d.trim());
  }

  let disabled: string[] | undefined;
  if (obj["disabled"] !== undefined) {
    if (!Array.isArray(obj["disabled"]) || !obj["disabled"].every((d) => typeof d === "string" && d.trim() !== "")) {
      throw new Error("配置格式非法: autoDiscover.disabled 必须是非空字符串数组");
    }
    disabled = obj["disabled"].map((d) => d.trim());
  }

  return {
    enabled: enabled as boolean | undefined,
    dirs,
    disabled
  };
}

export function validateAppConfig(
  raw: unknown,
  options?: { allowOptionalPlugins?: boolean | undefined }
): AppConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("配置格式非法: 根节点必须是对象");
  }

  const root = raw as { plugins?: unknown; autoDiscover?: unknown; registry?: unknown };
  if (root.plugins === undefined) {
    if (!options?.allowOptionalPlugins) {
      throw new Error("配置格式非法: 根节点必须包含 plugins 数组");
    }
  } else if (!Array.isArray(root.plugins)) {
    throw new Error("配置格式非法: plugins 必须是数组");
  }

  const rawPlugins = Array.isArray(root.plugins) ? root.plugins : [];
  const plugins: PluginEntryConfig[] = [];

  for (const item of rawPlugins) {
    if (typeof item !== "object" || item === null || typeof (item as { id?: unknown }).id !== "string") {
      throw new Error("配置格式非法: 每个插件项必须包含字符串 id");
    }
    const entry = item as {
      id: string;
      enabled?: unknown;
      modulePath?: unknown;
      packageName?: unknown;
      subpath?: unknown;
      permissionTier?: unknown;
      config?: unknown;
    };
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new Error(`插件 '${entry.id}' 的 enabled 字段必须是布尔值`);
    }
    if (entry.modulePath !== undefined && typeof entry.modulePath !== "string") {
      throw new Error(`插件 '${entry.id}' 的 modulePath 字段必须是字符串`);
    }
    if (entry.packageName !== undefined) {
      if (typeof entry.packageName !== "string" || entry.packageName.trim() === "") {
        throw new Error(`插件 '${entry.id}' 的 packageName 字段必须是非空字符串`);
      }
      assertValidNpmPackageName(entry.packageName.trim());
    }
    if (entry.modulePath !== undefined && entry.packageName !== undefined) {
      throw new Error(`插件 '${entry.id}' 不能同时指定 modulePath 与 packageName`);
    }
    if (entry.subpath !== undefined) {
      if (
        typeof entry.subpath !== "string" ||
        !entry.subpath.startsWith("./") ||
        entry.subpath.includes("..")
      ) {
        throw new Error(`插件 '${entry.id}' 的 subpath 必须以 './' 开头且不能包含 '..'`);
      }
    }
    const permissionTier = validatePermissionTier(
      entry.permissionTier,
      `插件 '${entry.id}' 的 permissionTier`
    );

    plugins.push({
      id: entry.id,
      enabled: entry.enabled as boolean | undefined,
      modulePath: entry.modulePath as string | undefined,
      packageName: typeof entry.packageName === "string" ? entry.packageName.trim() : undefined,
      subpath: entry.subpath as string | undefined,
      permissionTier,
      config: entry.config === null ? undefined : entry.config
    });
  }

  const autoDiscover = validateAutoDiscoverConfig(root.autoDiscover);
  const registry = validateRegistryConfig(root.registry);
  return {
    plugins,
    ...(autoDiscover ? { autoDiscover } : {}),
    ...(registry ? { registry } : {})
  };
}

/**
 * 解析并校验配置文件文本（自动识别 .json / .yaml / .yml）。
 */
export function parseAppConfigText(
  rawText: string,
  filePath?: string,
  options?: { allowOptionalPlugins?: boolean | undefined }
): AppConfig {
  const ext = filePath ? extname(filePath).toLowerCase() : "";
  let parsed: unknown;

  if (ext === ".yaml" || ext === ".yml") {
    parsed = parseYaml(rawText);
  } else if (ext === ".json") {
    parsed = JSON.parse(rawText);
  } else {
    const trimmed = rawText.replace(/^\uFEFF/, "").trimStart();
    parsed = trimmed.startsWith("{") || trimmed.startsWith("[") ? JSON.parse(rawText) : parseYaml(rawText);
  }

  return validateAppConfig(parsed, options);
}

export async function loadAppConfigFile(filePath: string): Promise<AppConfig> {
  const rawText = await readFile(filePath, "utf-8");
  return parseAppConfigText(rawText, filePath);
}
