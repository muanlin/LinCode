/**
 * LinCode - P15-3 独立 npm 包插件加载器与兼容预检
 *
 * 仅从本地已安装的 node_modules 解析插件包（绝不自动执行 npm install），
 * 并在执行插件代码前完成包名白名单、apiVersion 兼容性与 permissionTier 校验。
 */

import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { PLUGIN_API_VERSION, type PluginDefinition } from "../contracts/plugin.ts";
import {
  PLUGIN_PERMISSION_TIER_RANK,
  type PluginPackageManifestMeta,
  type PluginPermissionTier
} from "../contracts/services.ts";
import { assertValidNpmPackageName } from "../config/app-config.ts";
import { loadExternalPluginModule } from "./plugin-discovery.ts";

const VALID_TIERS = new Set<PluginPermissionTier>([
  "readonly",
  "workspace-write",
  "exec",
  "network",
  "full"
]);

export function isApiVersionCompatible(
  declared: string,
  host: string = PLUGIN_API_VERSION
): boolean {
  const parse = (v: string): [number, number] | undefined => {
    const m = /^(\d+)\.(\d+)$/.exec(v.trim());
    if (!m) return undefined;
    return [Number(m[1]), Number(m[2])];
  };
  const d = parse(declared);
  const h = parse(host);
  if (!d || !h) {
    return false;
  }
  return d[0] === h[0] && d[1] <= h[1];
}

function isInsideDir(baseDir: string, target: string): boolean {
  const rel = relative(baseDir, target);
  if (rel === "") return true;
  return (
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function parseManifestMeta(raw: unknown): PluginPackageManifestMeta | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const apiVersion =
    typeof r["apiVersion"] === "string" && r["apiVersion"].trim() !== ""
      ? r["apiVersion"].trim()
      : PLUGIN_API_VERSION;
  const tierRaw = r["permissionTier"];
  const permissionTier: PluginPermissionTier =
    typeof tierRaw === "string" && VALID_TIERS.has(tierRaw as PluginPermissionTier)
      ? (tierRaw as PluginPermissionTier)
      : "workspace-write";

  return {
    apiVersion,
    pluginId: typeof r["pluginId"] === "string" ? r["pluginId"] : undefined,
    entry: typeof r["entry"] === "string" ? r["entry"] : undefined,
    permissionTier,
    displayName: typeof r["displayName"] === "string" ? r["displayName"] : undefined,
    description: typeof r["description"] === "string" ? r["description"] : undefined,
    tags: Array.isArray(r["tags"])
      ? r["tags"].filter((t): t is string => typeof t === "string")
      : undefined
  };
}

export interface ResolvedNpmPluginPackage {
  packageName: string;
  packageVersion: string;
  pkgDir: string;
  entryAbsPath: string;
  permissionTier: PluginPermissionTier;
  manifestMeta?: PluginPackageManifestMeta | undefined;
}

export async function resolveNpmPluginPackage(options: {
  rootDir: string;
  packageName: string;
  subpath?: string | undefined;
  allowedPackages?: readonly string[] | undefined;
  maxPermissionTier?: PluginPermissionTier | undefined;
  overridePermissionTier?: PluginPermissionTier | undefined;
}): Promise<ResolvedNpmPluginPackage> {
  assertValidNpmPackageName(options.packageName);

  if (
    options.allowedPackages &&
    options.allowedPackages.length > 0 &&
    !options.allowedPackages.includes(options.packageName)
  ) {
    throw new Error(`npm 插件包 '${options.packageName}' 未在 registry.allowedPackages 白名单中`);
  }

  const req = createRequire(resolve(options.rootDir, "package.json"));
  let pkgJsonPath: string;
  try {
    pkgJsonPath = req.resolve(`${options.packageName}/package.json`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `无法解析本地 npm 插件包 '${options.packageName}'（请先手动安装，LinCode 不会自动执行 npm install）: ${msg}`
    );
  }

  const pkgDir = dirname(pkgJsonPath);
  const pkgRaw = JSON.parse(await readFile(pkgJsonPath, "utf-8")) as Record<string, unknown>;
  const packageVersion = typeof pkgRaw["version"] === "string" ? pkgRaw["version"] : "0.0.0";
  const manifestMeta = parseManifestMeta(pkgRaw["lincode"]);

  if (manifestMeta && !isApiVersionCompatible(manifestMeta.apiVersion)) {
    throw new Error(
      `npm 插件包 '${options.packageName}' 声明的 apiVersion '${manifestMeta.apiVersion}' 与当前宿主 '${PLUGIN_API_VERSION}' 不兼容`
    );
  }

  const declaredTier: PluginPermissionTier = manifestMeta?.permissionTier ?? "workspace-write";
  const effectiveTier: PluginPermissionTier = options.overridePermissionTier ?? declaredTier;

  if (options.maxPermissionTier) {
    const maxRank = PLUGIN_PERMISSION_TIER_RANK[options.maxPermissionTier];
    const actualRank = PLUGIN_PERMISSION_TIER_RANK[effectiveTier];
    if (actualRank > maxRank) {
      throw new Error(
        `npm 插件包 '${options.packageName}' 权限等级 '${effectiveTier}' 超出上限 '${options.maxPermissionTier}'`
      );
    }
  }

  let entryAbsPath: string;
  if (options.subpath) {
    const cleanSub = options.subpath.replace(/^\.\//, "");
    entryAbsPath = req.resolve(`${options.packageName}/${cleanSub}`);
  } else if (manifestMeta?.entry) {
    entryAbsPath = resolve(pkgDir, manifestMeta.entry);
  } else {
    entryAbsPath = req.resolve(options.packageName);
  }

  if (!isInsideDir(pkgDir, entryAbsPath)) {
    throw new Error(`npm 插件包 '${options.packageName}' 入口路径超出包目录边界`);
  }

  return {
    packageName: options.packageName,
    packageVersion,
    pkgDir,
    entryAbsPath,
    permissionTier: effectiveTier,
    manifestMeta
  };
}

export async function loadNpmPluginModule(options: {
  rootDir: string;
  packageName: string;
  fallbackId: string;
  subpath?: string | undefined;
  allowedPackages?: readonly string[] | undefined;
  maxPermissionTier?: PluginPermissionTier | undefined;
  overridePermissionTier?: PluginPermissionTier | undefined;
  bustCache?: boolean | undefined;
}): Promise<{
  definition: PluginDefinition<unknown>;
  packageVersion: string;
  entryAbsPath: string;
  permissionTier: PluginPermissionTier;
}> {
  const resolved = await resolveNpmPluginPackage(options);
  const definition = await loadExternalPluginModule(
    resolved.entryAbsPath,
    options.fallbackId,
    options.bustCache
  );

  if (!isApiVersionCompatible(definition.apiVersion)) {
    throw new Error(
      `npm 插件包 '${options.packageName}' 导出插件 '${definition.id}' 的 apiVersion '${definition.apiVersion}' 与宿主 '${PLUGIN_API_VERSION}' 不兼容`
    );
  }

  return {
    definition,
    packageVersion: resolved.packageVersion,
    entryAbsPath: resolved.entryAbsPath,
    permissionTier: resolved.permissionTier
  };
}
