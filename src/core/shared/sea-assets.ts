/**
 * LinCode - Node.js Single Executable Application (SEA) 内嵌资产读取层
 *
 * 职责：
 * - 在开发态 / npm 包态：`isSeaRuntime()` 返回 `false`，所有读取回退到常规文件系统；
 * - 在单文件 `.exe` (Node.js SEA) 态：直接从内置 SEA Blob 读取 `package.json`、
 *   默认配置（`configs/*`）、Web UI 静态资源（`src/web/public/*`）与 `lincode-manifest.json`，
 *   无需在可执行文件旁附带源码或静态目录。
 */

import * as nodeSea from "node:sea";

interface SeaModuleLike {
  isSea?: () => boolean;
  getAsset?: (key: string, encoding?: string) => string | ArrayBuffer;
  getRawAsset?: (key: string) => ArrayBuffer;
  getAssetKeys?: () => string[];
}

const seaApi = nodeSea as unknown as SeaModuleLike;

/** 当前进程是否以 Node.js SEA 单文件可执行程序运行 */
export function isSeaRuntime(): boolean {
  try {
    return typeof seaApi.isSea === "function" && seaApi.isSea() === true;
  } catch {
    return false;
  }
}

/** 从 SEA 内嵌资产读取 UTF-8 文本；非 SEA 环境或键不存在时返回 `undefined` */
export function getSeaAssetText(key: string): string | undefined {
  if (!isSeaRuntime() || typeof seaApi.getAsset !== "function") {
    return undefined;
  }
  const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    const val = seaApi.getAsset(normalized, "utf8");
    return typeof val === "string" ? val : Buffer.from(val).toString("utf-8");
  } catch {
    return undefined;
  }
}

/** 从 SEA 内嵌资产读取二进制 Buffer；非 SEA 环境或键不存在时返回 `undefined` */
export function getSeaAssetBuffer(key: string): Buffer | undefined {
  if (!isSeaRuntime() || typeof seaApi.getRawAsset !== "function") {
    return undefined;
  }
  const normalized = key.replace(/\\/g, "/").replace(/^\/+/, "");
  try {
    const raw = seaApi.getRawAsset(normalized);
    return Buffer.from(raw);
  } catch {
    return undefined;
  }
}

/** 列出当前 SEA 可执行文件内嵌的全部资产键 */
export function listSeaAssetKeys(): readonly string[] {
  if (!isSeaRuntime() || typeof seaApi.getAssetKeys !== "function") {
    return [];
  }
  try {
    return seaApi.getAssetKeys();
  } catch {
    return [];
  }
}
