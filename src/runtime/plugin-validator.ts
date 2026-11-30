/**
 * LinCode - 插件静态与契约校验器 (plugin-validator)
 *
 * 为 Creator Mode（validate_plugin / mount_plugin）提供挂载前校验：
 * 1. 工作区路径安全守卫（resolveSafeExistingPath）
 * 2. 边界隔离检查（禁止外部插件直接导入 src/plugins/* 内部实现）
 * 3. TypeScript 严格类型检查（tsc --noEmit）
 * 4. 模块导出契约适配（adaptPluginModule / apiVersion / validateConfig / 服务冲突检查）
 */

import { execFile } from "node:child_process";
import { access, readFile, realpath } from "node:fs/promises";
import { basename, dirname, extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PLUGIN_API_VERSION } from "../contracts/plugin.ts";
import type { ManagedPluginRecord } from "../contracts/services.ts";
import { resolveSafeExistingPath } from "../tools/path-guard.ts";
import { loadExternalPluginModule } from "./plugin-discovery.ts";

const execFileAsync = promisify(execFile);

const LINCODE_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface ValidatePluginFileOptions {
  rootDir: string;
  targetPath: string;
  pluginId?: string | undefined;
  config?: unknown;
  skipTypecheck?: boolean | undefined;
  existingPlugins?: readonly ManagedPluginRecord[] | undefined;
}

export interface PluginValidationResult {
  valid: boolean;
  targetPath: string;
  relPath: string;
  pluginId: string;
  version?: string | undefined;
  apiVersion?: string | undefined;
  provides: string[];
  requires: string[];
  optionalRequires: string[];
  missingRequires: string[];
  typecheck: "passed" | "skipped" | "failed";
  errors: string[];
  warnings: string[];
}

async function resolveTscPath(rootDir: string): Promise<string | undefined> {
  const candidates = [
    resolve(rootDir, "node_modules/typescript/bin/tsc"),
    resolve(LINCODE_REPO_ROOT, "node_modules/typescript/bin/tsc")
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return undefined;
}

async function resolveTypeRootsDir(rootDir: string): Promise<string | undefined> {
  const candidates = [
    resolve(rootDir, "node_modules/@types"),
    resolve(LINCODE_REPO_ROOT, "node_modules/@types")
  ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return undefined;
}

function checkForbiddenInternalImports(source: string): string[] {
  const errors: string[] = [];
  const importRe = /^\s*(?:import|export)\b[^;\n]*?\bfrom\s+["']([^"']+)["']/gm;
  let match: RegExpExecArray | null;
  while ((match = importRe.exec(source)) !== null) {
    const spec = match[1] ?? "";
    if (/(?:^|\/)src\/plugins\/|\.\.\/plugins\//.test(spec)) {
      errors.push(
        `违反插件隔离边界: 禁止直接导入内部插件模块 '${spec}'，请改从 src/sdk.ts 导入公共契约与 ServiceKey`
      );
    }
  }
  return errors;
}

async function runSingleFileTypecheck(
  rootDir: string,
  absFile: string
): Promise<{ status: "passed" | "skipped" | "failed"; diagnostics: string[] }> {
  const tscPath = await resolveTscPath(rootDir);
  if (!tscPath) {
    return { status: "skipped", diagnostics: [] };
  }

  const args = [
    tscPath,
    "--noEmit",
    "--target",
    "ES2024",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--strict",
    "--noUncheckedIndexedAccess",
    "--exactOptionalPropertyTypes",
    "--verbatimModuleSyntax",
    "--allowImportingTsExtensions",
    "--skipLibCheck"
  ];

  const typeRootsDir = await resolveTypeRootsDir(rootDir);
  if (typeRootsDir) {
    args.push("--typeRoots", typeRootsDir);
  }
  args.push(absFile);

  try {
    await execFileAsync(process.execPath, args, {
      cwd: rootDir,
      timeout: 15_000,
      maxBuffer: 512 * 1024
    });
    return { status: "passed", diagnostics: [] };
  } catch (err: unknown) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout.trim() : "";
    const stderr = typeof e.stderr === "string" ? e.stderr.trim() : "";
    const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
    const lines = combined
      ? combined.split(/\r?\n/).slice(0, 20)
      : [e.message ?? "TypeScript 类型检查失败"];
    return { status: "failed", diagnostics: lines };
  }
}

export async function validatePluginFile(
  options: ValidatePluginFileOptions
): Promise<PluginValidationResult> {
  const realRoot = await realpath(options.rootDir);
  const absFile = await resolveSafeExistingPath(options.rootDir, options.targetPath);
  const relPath = relative(realRoot, absFile).replace(/\\/g, "/");
  const ext = extname(absFile);
  const fallbackId = options.pluginId?.trim() || basename(absFile, ext);

  const errors: string[] = [];
  const warnings: string[] = [];

  const source = await readFile(absFile, "utf-8");
  errors.push(...checkForbiddenInternalImports(source));

  let typecheck: "passed" | "skipped" | "failed" = "skipped";
  const usesFileUrlImport = /\bfrom\s+["']file:\/\//.test(source);
  const isTsFile = ext === ".ts" || ext === ".mts";

  if (!options.skipTypecheck && isTsFile && !usesFileUrlImport) {
    const tc = await runSingleFileTypecheck(realRoot, absFile);
    typecheck = tc.status;
    if (tc.status === "failed") {
      errors.push(...tc.diagnostics.map((d) => `[typecheck] ${d}`));
    }
  } else if (usesFileUrlImport) {
    warnings.push("检测到 file:// URL 导入，已跳过 tsc 静态检查并继续执行运行时契约检查");
  }

  let pluginId = fallbackId;
  let version: string | undefined;
  let apiVersion: string | undefined;
  let provides: string[] = [];
  let requires: string[] = [];
  let optionalRequires: string[] = [];
  let missingRequires: string[] = [];

  try {
    const def = await loadExternalPluginModule(absFile, fallbackId, true);
    pluginId = def.id;
    version = def.version;
    apiVersion = def.apiVersion;
    provides = (def.provides ?? []).map((k) => k.id);
    requires = (def.requires ?? []).map((k) => k.id);
    optionalRequires = (def.optionalRequires ?? []).map((k) => k.id);

    if (def.apiVersion !== PLUGIN_API_VERSION) {
      errors.push(
        `apiVersion '${def.apiVersion}' 不受支持（当前要求 '${PLUGIN_API_VERSION}'）`
      );
    }

    if (def.validateConfig) {
      try {
        def.validateConfig(options.config);
      } catch (cfgErr: unknown) {
        errors.push(
          `validateConfig 校验失败: ${cfgErr instanceof Error ? cfgErr.message : String(cfgErr)}`
        );
      }
    }

    if (options.existingPlugins) {
      const activeServices = new Map<string, string>();
      const declaredServices = new Map<string, string>();
      for (const existing of options.existingPlugins) {
        if (existing.id === def.id || !existing.enabled) {
          continue;
        }
        for (const svcId of existing.provides) {
          declaredServices.set(svcId, existing.id);
          if (existing.state === "active") {
            activeServices.set(svcId, existing.id);
          }
        }
      }

      for (const svcId of provides) {
        const conflictOwner = declaredServices.get(svcId);
        if (conflictOwner) {
          errors.push(`服务提供者冲突: '${svcId}' 已由插件 '${conflictOwner}' 提供`);
        }
      }

      missingRequires = requires.filter((reqId) => !activeServices.has(reqId));
      if (missingRequires.length > 0) {
        warnings.push(
          `当前缺少强依赖服务 [${missingRequires.join(", ")}]，热挂载后将先进入 dormant 休眠态等待依赖就绪`
        );
      }
    }
  } catch (err: unknown) {
    errors.push(
      `模块契约加载失败: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  return {
    valid: errors.length === 0,
    targetPath: options.targetPath,
    relPath,
    pluginId,
    version,
    apiVersion,
    provides,
    requires,
    optionalRequires,
    missingRequires,
    typecheck,
    errors,
    warnings
  };
}
