#!/usr/bin/env node
import { existsSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSeaRuntime } from "../src/core/shared/sea-assets.ts";
import { runBootstrap } from "../src/host.ts";

function resolveDefaultConfigPath(): string {
  if (isSeaRuntime()) {
    // 清理上一次 Windows 单文件自更新遗留的 .old 备份
    const oldExe = `${process.execPath}.old`;
    if (existsSync(oldExe)) {
      try {
        unlinkSync(oldExe);
      } catch {
        // 忽略清理异常
      }
    }
    return "sea:configs/default-tui.json";
  }
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const localConfig = resolve(__dirname, "..", "configs/default-tui.json");
  const rootConfig = resolve(__dirname, "..", "..", "configs/default-tui.json");
  return existsSync(localConfig) ? localConfig : rootConfig;
}

const defaultConfigPath = resolveDefaultConfigPath();

runBootstrap(defaultConfigPath).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[启动失败] ${msg}`);
  process.exitCode = 1;
});
