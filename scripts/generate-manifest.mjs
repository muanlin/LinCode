import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildFrameworkManifest, MANIFEST_FILENAME } from "../src/updater/manifest.ts";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = await buildFrameworkManifest(rootDir);
const outPath = resolve(rootDir, MANIFEST_FILENAME);
await writeFile(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");

const moduleCount = Object.keys(manifest.modules).length;
const fileCount = Object.keys(manifest.files).length;
console.log(
  `[manifest] 已生成 ${MANIFEST_FILENAME} (v${manifest.version}, ${moduleCount} 个模块, ${fileCount} 个受管文件)`
);
