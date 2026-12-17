/**
 * LinCode - 统一用户凭证读写（credentials.json，权限 0600）
 *
 * 读取优先级与统一模型管理器约定保持一致：
 * 1. 用户通过模型管理器保存的凭证（credentials.json / 测试内存态）；
 * 2. 回退读取进程环境变量（如 DEEPSEEK_API_KEY、DASHSCOPE_API_KEY）。
 *
 * 真实密钥只保存在受限权限的用户目录凭证文件中，绝不写入工作区配置或日志。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface CredentialStoreOptions {
  /** 显式指定凭证文件路径；false 表示仅使用内存态 */
  path?: string | false | undefined;
  /** 环境变量表（默认 process.env） */
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

const memoryCredentials = new Map<string, string>();

/** 解析凭证文件路径；测试环境（NODE_TEST_CONTEXT）默认使用内存态避免污染宿主机 */
export function resolveCredentialsPath(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const override = env["LINCODE_CREDENTIALS_PATH"]?.trim();
  if (override) {
    return override;
  }
  if (env["NODE_TEST_CONTEXT"] !== undefined) {
    return undefined;
  }
  const homeBase = env["LINCODE_HOME_DIR"]?.trim() || join(homedir(), ".lincode");
  return join(homeBase, "credentials.json");
}

function resolvePath(options: CredentialStoreOptions | undefined): string | undefined {
  if (options?.path === false) {
    return undefined;
  }
  if (typeof options?.path === "string") {
    return options.path;
  }
  return resolveCredentialsPath(options?.env ?? process.env);
}

function readCredentialFile(path: string): Record<string, string> {
  if (!existsSync(path)) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim() !== "") {
        out[key] = value.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeCredentialFile(path: string, values: Record<string, string>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(values, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    renameSync(tmp, path);
  } catch {
    // Windows 下跨设备或占用时退回覆盖写并清理临时文件
    writeFileSync(path, `${JSON.stringify(values, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      unlinkSync(tmp);
    } catch {
      // 忽略临时文件清理失败
    }
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows 等平台不支持 POSIX 权限位时忽略
  }
}

function isValidEnvName(envName: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName);
}

/** 读取已保存凭证（不回退环境变量） */
export function getStoredUserCredential(
  envName: string,
  options?: CredentialStoreOptions
): string | undefined {
  const cleanName = envName.trim();
  if (cleanName === "") {
    return undefined;
  }
  const path = resolvePath(options);
  if (path === undefined) {
    return memoryCredentials.get(cleanName);
  }
  return readCredentialFile(path)[cleanName];
}

/** 是否存在用户已保存凭证 */
export function hasStoredUserCredential(envName: string, options?: CredentialStoreOptions): boolean {
  return getStoredUserCredential(envName, options) !== undefined;
}

/**
 * 解析凭证：已保存凭证优先于环境变量；清除已存凭证后自动回退环境变量。
 */
export function resolveUserCredential(
  envName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: CredentialStoreOptions
): string | undefined {
  const cleanName = envName.trim();
  if (cleanName === "") {
    return undefined;
  }
  const stored = getStoredUserCredential(cleanName, {
    ...(options?.path !== undefined ? { path: options.path } : {}),
    env
  });
  if (stored) {
    return stored;
  }
  const fromEnv = env[cleanName]?.trim();
  return fromEnv ? fromEnv : undefined;
}

/** 解析凭证来源（用于 UI 展示“已保存 / 环境变量 / 未配置”） */
export function getUserCredentialSource(
  envName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: CredentialStoreOptions
): "stored" | "env" | "missing" {
  const cleanName = envName.trim();
  if (cleanName === "") {
    return "missing";
  }
  if (
    getStoredUserCredential(cleanName, {
      ...(options?.path !== undefined ? { path: options.path } : {}),
      env
    })
  ) {
    return "stored";
  }
  return env[cleanName]?.trim() ? "env" : "missing";
}

/** 原子保存凭证（0600 权限）；无可用文件路径时保存在当前进程内存态 */
export function saveUserCredential(
  envName: string,
  apiKey: string,
  options?: CredentialStoreOptions
): void {
  const cleanName = envName.trim();
  const cleanKey = apiKey.trim();
  if (!isValidEnvName(cleanName)) {
    throw new Error(`非法凭证环境变量名 '${envName}'`);
  }
  if (cleanKey === "") {
    throw new Error("API Key 不能为空");
  }
  const path = resolvePath(options);
  if (path === undefined) {
    memoryCredentials.set(cleanName, cleanKey);
    return;
  }
  const values = readCredentialFile(path);
  values[cleanName] = cleanKey;
  writeCredentialFile(path, values);
}

/** 删除已保存凭证；返回是否存在被删除项 */
export function deleteUserCredential(
  envName: string,
  options?: CredentialStoreOptions
): boolean {
  const cleanName = envName.trim();
  if (cleanName === "") {
    return false;
  }
  const path = resolvePath(options);
  if (path === undefined) {
    return memoryCredentials.delete(cleanName);
  }
  const values = readCredentialFile(path);
  if (!(cleanName in values)) {
    return false;
  }
  delete values[cleanName];
  writeCredentialFile(path, values);
  return true;
}

/** 返回脱敏后的凭证；无凭证返回 undefined */
export function getMaskedUserCredential(
  envName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: CredentialStoreOptions
): string | undefined {
  const raw = resolveUserCredential(envName, env, options);
  if (!raw) {
    return undefined;
  }
  return raw.length > 8 ? `${raw.slice(0, 3)}...${raw.slice(-4)}` : "****";
}

/** 测试辅助：清空无文件路径时的内存凭证 */
export function clearMemoryCredentials(): void {
  memoryCredentials.clear();
}