/**
 * LinCode - Node.js SEA 单文件可执行程序自更新器
 *
 * 针对 Windows 平台运行中无法直接覆写 `.exe` 的系统限制，采用经典的原子重命名替换流程：
 * 1. 下载目标 Release 的平台资产（如 `lincode-win-x64.exe`）到 `<execPath>.new`；
 * 2. 校验文件非空及 PE 文件头 (`MZ`)；
 * 3. 将当前运行中的 `<execPath>` 重命名为 `<execPath>.old`（Windows 允许重命名运行中的 exe）；
 * 4. 将 `<execPath>.new` 重命名为 `<execPath>`，若失败自动回滚 `.old`；
 * 5. 下次启动时由 `bin/lincode.ts` 自动清理 `.old` 备份。
 */

import { chmod, rename, unlink, writeFile } from "node:fs/promises";

export interface SeaBinaryUpdateOptions {
  readonly repo: string;
  readonly tag: string;
  readonly execPath?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onProgress?: ((phase: string) => void) | undefined;
}

export interface SeaBinaryUpdateResult {
  readonly ok: boolean;
  readonly updated: boolean;
  readonly assetName: string;
  readonly downloadUrl: string;
  readonly message: string;
}

export function resolveSeaAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const platTag = platform === "win32" ? "win" : platform;
  const ext = platform === "win32" ? ".exe" : "";
  return `lincode-${platTag}-${arch}${ext}`;
}

export async function applySeaBinaryUpdate(
  options: SeaBinaryUpdateOptions
): Promise<SeaBinaryUpdateResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const execPath = options.execPath ?? process.execPath;
  const assetName = resolveSeaAssetName(platform, arch);
  const downloadUrl = `https://github.com/${options.repo}/releases/download/${options.tag}/${assetName}`;

  if (options.dryRun) {
    return {
      ok: true,
      updated: false,
      assetName,
      downloadUrl,
      message: `[预览] 将下载单文件程序 ${assetName} (${options.tag}) 并替换 ${execPath}`
    };
  }

  options.onProgress?.(`下载单文件可执行程序 ${assetName}`);
  const fetchFn = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 60_000);
  let buf: Buffer;
  try {
    const res = await fetchFn(downloadUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "User-Agent": "LinCode-Updater/1.5" }
    });
    if (!res.ok) {
      return {
        ok: false,
        updated: false,
        assetName,
        downloadUrl,
        message: `下载 ${assetName} 失败 (HTTP ${res.status})，请确认 Release ${options.tag} 包含该平台二进制资产`
      };
    }
    buf = Buffer.from(await res.arrayBuffer());
  } catch (err: unknown) {
    return {
      ok: false,
      updated: false,
      assetName,
      downloadUrl,
      message: `下载 ${assetName} 异常: ${err instanceof Error ? err.message : String(err)}`
    };
  } finally {
    clearTimeout(timer);
  }

  if (buf.length < 16) {
    return {
      ok: false,
      updated: false,
      assetName,
      downloadUrl,
      message: `下载的 ${assetName} 内容异常（体积过小: ${buf.length} 字节）`
    };
  }
  if (platform === "win32" && (buf[0] !== 0x4d || buf[1] !== 0x5a)) {
    return {
      ok: false,
      updated: false,
      assetName,
      downloadUrl,
      message: `下载的 ${assetName} 不是有效的 Windows PE 可执行文件`
    };
  }

  options.onProgress?.("原子替换本地可执行文件");
  const newPath = `${execPath}.new`;
  const oldPath = `${execPath}.old`;
  await writeFile(newPath, buf);
  if (platform !== "win32") {
    await chmod(newPath, 0o755);
  }

  await unlink(oldPath).catch(() => {});
  let movedOld = false;
  try {
    await rename(execPath, oldPath);
    movedOld = true;
    await rename(newPath, execPath);
  } catch (err: unknown) {
    if (movedOld) {
      await rename(oldPath, execPath).catch(() => {});
    }
    await unlink(newPath).catch(() => {});
    return {
      ok: false,
      updated: false,
      assetName,
      downloadUrl,
      message: `替换可执行文件失败: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  return {
    ok: true,
    updated: true,
    assetName,
    downloadUrl,
    message: `已将单文件程序更新至 ${options.tag} (${assetName})，请重新启动生效。`
  };
}
