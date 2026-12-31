/**
 * LinCode - Windows 桌面端隔离构建脚本 (WebView2 原生宿主)
 *
 * 输出到独立目录 `dist-desktop/`，绝不覆盖现有 `dist/lincode.exe` CLI 发布产物。
 * 默认以自包含模式（--self-contained，内含 .NET 8 运行时，零外部运行库依赖）发布；
 * 开发期可传 `--framework-dependent` 构建轻量框架依赖版。
 * 构建完成后自动执行 `--smoke-test` 冒烟验证并报告产物体积。
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "../src/version.ts";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appVersion = APP_VERSION || "1.0.0";
const coreVersion = appVersion.split("-")[0] || "1.0.0";
const numericVersion = /^\d+\.\d+\.\d+$/.test(coreVersion) ? `${coreVersion}.0` : "1.0.0.0";
const csprojPath = resolve(rootDir, "desktop", "LinCode.Desktop", "LinCode.Desktop.csproj");
const outDir = resolve(rootDir, "dist-desktop");
const args = new Set(process.argv.slice(2));
const frameworkDependent = args.has("--framework-dependent") || args.has("--no-self-contained");
const selfContained = !frameworkDependent;

if (process.platform !== "win32") {
  console.error("[build:desktop] 当前脚本仅支持在 Windows 平台构建 WebView2 原生宿主。");
  process.exit(1);
}

if (existsSync(outDir)) {
  for (const entry of readdirSync(outDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.endsWith("-desktop-data")) {
      continue;
    }
    try {
      rmSync(join(outDir, entry.name), { recursive: true, force: true });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code === "EPERM" || code === "EBUSY") {
        console.error("[build:desktop] 清理旧产物失败：请先关闭正在运行的 LinCodeDesktop.exe 再重试。");
        process.exit(1);
      }
      throw err;
    }
  }
}

console.log(
  `[build:desktop] 正在编译发布 LinCodeDesktop.exe v${appVersion} (${selfContained ? "self-contained 零依赖" : "framework-dependent 轻量开发"}) -> dist-desktop/ ...`
);
const pub = spawnSync(
  "dotnet",
  [
    "publish",
    csprojPath,
    "-c",
    "Release",
    "-r",
    "win-x64",
    selfContained ? "--self-contained" : "--no-self-contained",
    "-p:PublishSingleFile=true",
    "-p:IncludeNativeLibrariesForSelfExtract=false",
    ...(selfContained ? ["-p:EnableCompressionInSingleFile=true"] : []),
    `-p:Version=${appVersion}`,
    "-p:IncludeSourceRevisionInInformationalVersion=false",
    `-p:FileVersion=${numericVersion}`,
    `-p:AssemblyVersion=${numericVersion}`,
    "-p:DebugType=none",
    "-p:AllowedReferenceRelatedFileExtensions=none",
    "-o",
    outDir
  ],
  { cwd: rootDir, stdio: "inherit" }
);

if (pub.status !== 0) {
  console.error(`[build:desktop] dotnet publish 失败 (exit code ${pub.status ?? "unknown"})`);
  process.exit(pub.status ?? 1);
}

const exePath = resolve(outDir, "LinCodeDesktop.exe");
console.log("[build:desktop] 正在执行宿主冒烟验证 (--smoke-test) ...");
const smoke = spawnSync(exePath, ["--smoke-test"], { cwd: rootDir, encoding: "utf-8" });
if (smoke.status !== 0) {
  console.error(`[build:desktop] 冒烟验证失败 (exit code ${smoke.status}):\n${smoke.stderr || smoke.stdout}`);
  process.exit(1);
}

console.log("[build:desktop] ✓ 冒烟结果:", smoke.stdout.trim());
console.log("[build:desktop] 产出文件清单:");
let totalBytes = 0;
let fileCount = 0;
function walkSizes(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (dir === outDir && entry.isDirectory() && entry.name.endsWith("-desktop-data")) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSizes(full);
    } else if (entry.isFile()) {
      const size = statSync(full).size;
      totalBytes += size;
      fileCount += 1;
      if (dir === outDir) {
        console.log(`  - ${entry.name} (${(size / 1024).toFixed(1)} KB)`);
      }
    }
  }
}
walkSizes(outDir);
console.log(
  `[build:desktop] ✓ 候选产物就绪: ${exePath}（共 ${fileCount} 个文件，总计 ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB，未修改 dist/lincode.exe）`
);
