/**
 * LinCode - 应用配置解析与运行时校验 (JSON + YAML)
 */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { parseYaml } from "./yaml-parser.ts";

export interface PluginEntryConfig {
  id: string;
  enabled?: boolean | undefined;
  modulePath?: string | undefined;
  config?: unknown;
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

export function validateAppConfig(raw: unknown): AppConfig {
  if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { plugins?: unknown }).plugins)) {
    throw new Error("配置格式非法: 根节点必须包含 plugins 数组");
  }

  const root = raw as { plugins: unknown[]; autoDiscover?: unknown };
  const plugins: PluginEntryConfig[] = [];

  for (const item of root.plugins) {
    if (typeof item !== "object" || item === null || typeof (item as { id?: unknown }).id !== "string") {
      throw new Error("配置格式非法: 每个插件项必须包含字符串 id");
    }
    const entry = item as { id: string; enabled?: unknown; modulePath?: unknown; config?: unknown };
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
      throw new Error(`插件 '${entry.id}' 的 enabled 字段必须是布尔值`);
    }
    if (entry.modulePath !== undefined && typeof entry.modulePath !== "string") {
      throw new Error(`插件 '${entry.id}' 的 modulePath 字段必须是字符串`);
    }
    plugins.push({
      id: entry.id,
      enabled: entry.enabled as boolean | undefined,
      modulePath: entry.modulePath as string | undefined,
      config: entry.config === null ? undefined : entry.config
    });
  }

  const autoDiscover = validateAutoDiscoverConfig(root.autoDiscover);
  return {
    plugins,
    ...(autoDiscover ? { autoDiscover } : {})
  };
}

/**
 * 解析并校验配置文件文本（自动识别 .json / .yaml / .yml）。
 */
export function parseAppConfigText(rawText: string, filePath?: string): AppConfig {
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

  return validateAppConfig(parsed);
}

export async function loadAppConfigFile(filePath: string): Promise<AppConfig> {
  const rawText = await readFile(filePath, "utf-8");
  return parseAppConfigText(rawText, filePath);
}
