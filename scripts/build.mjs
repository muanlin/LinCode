import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = resolve(rootDir, "dist");

if (existsSync(distDir)) {
  rmSync(distDir, { recursive: true, force: true });
}

const tscBin = resolve(rootDir, "node_modules", "typescript", "bin", "tsc");
const result = spawnSync(process.execPath, [tscBin, "-p", "tsconfig.build.json"], {
  cwd: rootDir,
  stdio: "inherit"
});

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

const publicSrc = resolve(rootDir, "src", "web", "public");
const publicDest = resolve(distDir, "src", "web", "public");
if (existsSync(publicSrc)) {
  mkdirSync(publicDest, { recursive: true });
  cpSync(publicSrc, publicDest, { recursive: true });
}

const manifestScript = resolve(rootDir, "scripts", "generate-manifest.mjs");
if (existsSync(manifestScript)) {
  const manifestRes = spawnSync(process.execPath, [manifestScript], {
    cwd: rootDir,
    stdio: "inherit"
  });
  if (manifestRes.status !== 0) {
    process.exit(manifestRes.status ?? 1);
  }
}

console.log("[build] dist/ compiled and static assets copied.");
