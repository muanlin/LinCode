/**
 * LinCode - Windows 一键安装包统一构建脚本 (Inno Setup 6)
 *
 * 自动执行：
 * 1. 构建 CLI/后端单文件 `dist/lincode.exe`（若传 `--skip-builds` 则复用已有产物）
 * 2. 构建自包含零依赖桌面端宿主 `dist-desktop/`
 * 3. 调用 Inno Setup 6 (`ISCC.exe`) 编译产出：
 *    - `dist-installer/LinCode-Setup-<version>-x64.exe` (桌面端 + 内置 CLI)
 *    - `dist-installer/LinCode-CLI-Setup-<version>-x64.exe` (独立 CLI 安装包)
 */

import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const skipBuilds = args.has("--skip-builds");
const onlyDesktop = args.has("--desktop-only");
const onlyCli = args.has("--cli-only");

if (process.platform !== "win32") {
  console.error("[build:installer] 当前脚本仅支持在 Windows 平台构建安装包。");
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(resolve(rootDir, "package.json"), "utf8"));
const version = String(pkg.version || "0.0.0");

function runStep(label, command, cmdArgs) {
  console.log(`[build:installer] ${label} ...`);
  const res = spawnSync(command, cmdArgs, { cwd: rootDir, stdio: "inherit" });
  if (res.status !== 0) {
    console.error(`[build:installer] ${label} 失败 (exit code ${res.status ?? "unknown"})`);
    process.exit(res.status ?? 1);
  }
}

function findIscc() {
  const fromEnv = process.env["INNO_SETUP_ISCC"]?.trim();
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  const candidates = [
    "C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe",
    "C:\\Program Files\\Inno Setup 6\\ISCC.exe",
    resolve(process.env["LOCALAPPDATA"] || "", "Programs", "Inno Setup 6", "ISCC.exe")
  ];
  for (const p of candidates) {
    if (p && existsSync(p)) {
      return p;
    }
  }
  const probe = spawnSync("where", ["ISCC.exe"], { encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim()) {
    return probe.stdout.trim().split(/\r?\n/)[0];
  }
  return undefined;
}

if (!skipBuilds) {
  runStep("1/3 构建 CLI / 桌面后端 (dist/lincode.exe)", process.execPath, [
    resolve(rootDir, "scripts", "build-exe.mjs")
  ]);
  if (!onlyCli) {
    runStep("2/3 构建自包含桌面端宿主 (dist-desktop/)", process.execPath, [
      resolve(rootDir, "scripts", "build-desktop.mjs")
    ]);
  }
}

const iscc = findIscc();
if (!iscc) {
  console.error(
    "[build:installer] 未检测到 Inno Setup 6 (ISCC.exe)。\n" +
      "请先执行以下命令安装（或设置环境变量 INNO_SETUP_ISCC）：\n" +
      "  winget install JRSoftware.InnoSetup"
  );
  process.exit(1);
}

const outDir = resolve(rootDir, "dist-installer");
mkdirSync(outDir, { recursive: true });

const targets = [];
if (!onlyCli) {
  targets.push({
    name: "桌面端 + CLI 安装包",
    iss: resolve(rootDir, "installer", "lincode-desktop.iss"),
    out: resolve(outDir, `LinCode-Setup-${version}-x64.exe`)
  });
}
if (!onlyDesktop) {
  targets.push({
    name: "独立 CLI 安装包",
    iss: resolve(rootDir, "installer", "lincode-cli.iss"),
    out: resolve(outDir, `LinCode-CLI-Setup-${version}-x64.exe`)
  });
}

for (const target of targets) {
  runStep(`3/3 编译 ${target.name}`, iscc, [`/DAppVersion=${version}`, target.iss]);
  if (existsSync(target.out)) {
    const mb = (statSync(target.out).size / (1024 * 1024)).toFixed(2);
    console.log(`[build:installer] ✓ 已生成: ${target.out} (${mb} MiB)`);
  }
}
