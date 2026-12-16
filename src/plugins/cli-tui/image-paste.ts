/**
 * LinCode Official Plugin (cli-tui) - 终端图片粘贴、拖放与网页图片 URL 缓存工具
 *
 * 职责：
 * 1. 跨平台剪贴板图片抓取（Windows 位图/文件列表、macOS、Linux）与文本回退读取；
 * 2. 拖拽/粘贴本地图片路径自动识别（支持引号、PowerShell `& '...'` 与 `file://` URI）；
 * 3. 粘贴网页图片 URL（`http(s)://`）自动安全下载并缓存到 `.lincode/tmp/`；
 * 4. 轻量图片头尺寸解析（PNG/JPEG/GIF/WebP，无像素解码开销）与系统默认看图器打开原图；
 * 5. 生成工作区相对路径型 `ContentPart`（`source.type === "path"`），发送时由 `materializeAttachments`
 *    自动按需编码为多模态图像块提交给模型。
 */

import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ContentPart, ImageMediaType } from "../../contracts/model.ts";
import {
  inferMimeTypeFromFilename,
  isImageMediaType,
  MAX_BINARY_ATTACHMENT_BYTES
} from "../../context/attachments.ts";
import { resolveSafeWritePath } from "../../core/shared/path-guard.ts";

export interface StagedAttachmentView {
  readonly id: string;
  readonly index: number;
  readonly label: string;
  readonly isImage: boolean;
  readonly absPath?: string | undefined;
  readonly relPath?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly part: ContentPart;
}

export interface ClipboardImageResult {
  readonly captured: boolean;
  readonly absPath?: string | undefined;
  readonly mimeType?: ImageMediaType | undefined;
  readonly error?: string | undefined;
}

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

const MIME_TO_EXT: Readonly<Record<ImageMediaType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif"
};

// ── 1. 格式化与路径 / URL 识别 ────────────────────────────────────────────────

export function formatBytesShort(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "";
  }
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * 判断粘贴/拖拽进终端的文本是否为单个本地图片文件路径，并返回规范化后的路径。
 */
export function extractPastedImagePath(rawText: string): string | undefined {
  let candidate = rawText.trim();
  if (!candidate || candidate.includes("\n") || candidate.includes("\r")) {
    return undefined;
  }

  // PowerShell 拖拽文件常附带 `& 'C:\path\to\file.png'`
  if (candidate.startsWith("& ")) {
    candidate = candidate.slice(2).trim();
  }

  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }

  if (candidate.toLowerCase().startsWith("file://")) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return undefined;
    }
  } else if (process.platform !== "win32") {
    candidate = candidate.replace(/\\([ ()[\]'"])/g, "$1");
  }

  if (!candidate || /^https?:\/\//i.test(candidate)) {
    return undefined;
  }

  const ext = extname(candidate).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(ext)) {
    return undefined;
  }

  return candidate;
}

/**
 * 判断粘贴的文本是否为单行网页图片 URL（如浏览器右键“复制图片地址”）。
 */
export function extractPastedImageUrl(rawText: string): string | undefined {
  const candidate = rawText.trim().replace(/^["']|["']$/g, "");
  if (!candidate || candidate.includes("\n") || candidate.includes("\r") || /\s/.test(candidate)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  const pathname = parsed.pathname.toLowerCase();
  const ext = extname(pathname);
  if (IMAGE_EXTENSIONS.has(ext)) {
    return parsed.toString();
  }
  // 兼容常见图床/CDN 查询参数带格式提示（如 ?format=png / &fm=webp）
  const fmt = (
    parsed.searchParams.get("format") ??
    parsed.searchParams.get("fm") ??
    parsed.searchParams.get("ext") ??
    ""
  ).toLowerCase();
  if (fmt === "png" || fmt === "jpg" || fmt === "jpeg" || fmt === "webp" || fmt === "gif") {
    return parsed.toString();
  }
  return undefined;
}

/**
 * 尝试将粘贴的本地路径解析为存在且大小合法的图片文件。
 */
export async function resolvePastedImageFile(
  rawText: string,
  cwd: string
): Promise<{ absPath: string; mimeType: ImageMediaType; sizeBytes: number } | undefined> {
  const extracted = extractPastedImagePath(rawText);
  if (!extracted) {
    return undefined;
  }
  const absPath = isAbsolute(extracted) ? extracted : resolve(cwd, extracted);
  try {
    const st = await stat(absPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_BINARY_ATTACHMENT_BYTES) {
      return undefined;
    }
    const mime = inferMimeTypeFromFilename(absPath);
    if (!isImageMediaType(mime)) {
      return undefined;
    }
    return { absPath, mimeType: mime, sizeBytes: st.size };
  } catch {
    return undefined;
  }
}

/**
 * 将网页图片 URL 下载到工作区临时目录，供本地查看与模型解析（绕过模型端防盗链/无法直连限制）。
 */
export async function downloadImageUrlToWorkspace(
  imageUrl: string,
  cwd: string,
  workspaceStateDir = ".lincode",
  fetchImpl: typeof fetch = fetch
): Promise<{ absPath: string; relPath: string; mimeType: ImageMediaType; filename: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetchImpl(imageUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "LinCode/1.5 (+https://github.com/muanlin/LinCode)"
      }
    });
    if (!res.ok) {
      throw new Error(`下载图片失败 (HTTP ${res.status})`);
    }
    const contentLen = Number(res.headers.get("content-length") ?? "0");
    if (contentLen > MAX_BINARY_ATTACHMENT_BYTES) {
      throw new Error(`网页图片超过大小上限 (${formatBytesShort(MAX_BINARY_ATTACHMENT_BYTES)})`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      throw new Error("下载的图片内容为空");
    }
    if (buf.length > MAX_BINARY_ATTACHMENT_BYTES) {
      throw new Error(`网页图片超过大小上限 (${formatBytesShort(MAX_BINARY_ATTACHMENT_BYTES)})`);
    }

    const headerMime = (res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    const dims = parseImageDimensions(buf);
    const urlName = basename(new URL(imageUrl).pathname) || "";
    const inferredFromUrl = inferMimeTypeFromFilename(urlName);
    const mimeType: ImageMediaType | undefined = isImageMediaType(headerMime)
      ? headerMime
      : dims?.mimeType
        ? dims.mimeType
        : isImageMediaType(inferredFromUrl)
          ? inferredFromUrl
          : undefined;

    if (!mimeType) {
      throw new Error(`目标地址返回的不是受支持的图片格式 (${headerMime || "unknown"})`);
    }

    const ext = MIME_TO_EXT[mimeType];
    const safeStem = urlName
      .replace(/\.[^.]+$/, "")
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 32);
    const filename = safeStem ? `${safeStem}-${Date.now().toString(36)}${ext}` : `web-${Date.now()}${ext}`;
    const relPath = join(workspaceStateDir, "tmp", filename).replace(/\\/g, "/");
    const absPath = await resolveSafeWritePath(cwd, relPath);
    await mkdir(dirname(absPath), { recursive: true });
    await writeFile(absPath, buf);
    return { absPath, relPath, mimeType, filename };
  } finally {
    clearTimeout(timer);
  }
}

// ── 2. 跨平台剪贴板图片与文本读取 ──────────────────────────────────────────────

function runCommandBuffer(
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: options?.env ?? process.env
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr?.on("data", (c: Buffer) => errChunks.push(c));

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      rejectPromise(new Error(`执行 ${command} 超时`));
    }, options?.timeoutMs ?? 8_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString("utf8").trim()
      });
    });
  });
}

/**
 * 从系统剪贴板抓取图片并写入 `targetAbsPath`。
 * Windows 同时支持剪贴板位图（截图 / 浏览器右键“复制图片”）与资源管理器复制的图片文件。
 */
export async function captureClipboardImage(targetAbsPath: string): Promise<ClipboardImageResult> {
  await mkdir(dirname(targetAbsPath), { recursive: true });

  if (process.platform === "win32") {
    const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($img -ne $null) {
  $img.Save($env:LINCODE_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
  $img.Dispose()
  Write-Output "IMAGE"
  exit 0
}
$files = [System.Windows.Forms.Clipboard]::GetFileDropList()
if ($files -ne $null -and $files.Count -gt 0) {
  foreach ($f in $files) {
    $ext = [System.IO.Path]::GetExtension($f).ToLowerInvariant()
    if ($ext -in @('.png', '.jpg', '.jpeg', '.webp', '.gif')) {
      Write-Output ("FILE:" + $f)
      exit 0
    }
  }
}
exit 2
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      const res = await runCommandBuffer(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { env: { ...process.env, LINCODE_CLIP_OUT: targetAbsPath } }
      );
      if (res.code === 2) {
        return { captured: false };
      }
      if (res.code !== 0) {
        return { captured: false, error: res.stderr || "读取剪贴板失败" };
      }
      const line = res.stdout.toString("utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (line === "IMAGE") {
        return { captured: true, absPath: targetAbsPath, mimeType: "image/png" };
      }
      if (line.startsWith("FILE:")) {
        const srcPath = line.slice(5).trim();
        const mime = inferMimeTypeFromFilename(srcPath);
        if (isImageMediaType(mime)) {
          const ext = extname(srcPath).toLowerCase() || ".png";
          const destPath =
            targetAbsPath.endsWith(".png") && ext !== ".png"
              ? targetAbsPath.slice(0, -4) + ext
              : targetAbsPath;
          await copyFile(srcPath, destPath);
          return { captured: true, absPath: destPath, mimeType: mime };
        }
      }
      return { captured: false };
    } catch (err: unknown) {
      return { captured: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  if (process.platform === "darwin") {
    try {
      const r1 = await runCommandBuffer("pngpaste", [targetAbsPath], { timeoutMs: 4_000 });
      if (r1.code === 0) {
        return { captured: true, absPath: targetAbsPath, mimeType: "image/png" };
      }
    } catch {
      // pngpaste 未安装，继续尝试 osascript
    }
    const appleScript = `
set outPath to POSIX file "${targetAbsPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"
try
  set imgData to the clipboard as «class PNGf»
  set fRef to open for access outPath with write permission
  set eof fRef to 0
  write imgData to fRef
  close access fRef
  return "OK"
on error
  return "NONE"
end try
`;
    try {
      const r2 = await runCommandBuffer("osascript", ["-e", appleScript], { timeoutMs: 5_000 });
      if (r2.code === 0 && r2.stdout.toString("utf8").trim() === "OK") {
        return { captured: true, absPath: targetAbsPath, mimeType: "image/png" };
      }
      return { captured: false };
    } catch (err: unknown) {
      return { captured: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const linuxAttempts: Array<[string, string[]]> = [
    ["wl-paste", ["--no-newline", "--type", "image/png"]],
    ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]
  ];
  for (const [cmd, args] of linuxAttempts) {
    try {
      const r = await runCommandBuffer(cmd, args, { timeoutMs: 4_000 });
      if (r.code === 0 && r.stdout.length > 8 && r.stdout[0] === 0x89 && r.stdout[1] === 0x50) {
        await writeFile(targetAbsPath, r.stdout);
        return { captured: true, absPath: targetAbsPath, mimeType: "image/png" };
      }
    } catch {
      // 尝试下一个工具
    }
  }
  return { captured: false };
}

/**
 * 读取系统剪贴板纯文本（当 Ctrl+V 未检测到图片时的文本粘贴回退）。
 */
export async function readClipboardText(): Promise<string | undefined> {
  if (process.platform === "win32") {
    const script = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue
if ($t -ne $null) { [Console]::Out.Write($t) }
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      const r = await runCommandBuffer(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { timeoutMs: 4_000 }
      );
      if (r.code === 0 && r.stdout.length > 0) {
        return r.stdout.toString("utf8");
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  const attempts: Array<[string, string[]]> =
    process.platform === "darwin"
      ? [["pbpaste", []]]
      : [
          ["wl-paste", ["--no-newline"]],
          ["xclip", ["-selection", "clipboard", "-o"]],
          ["xsel", ["--clipboard", "--output"]]
        ];

  for (const [cmd, args] of attempts) {
    try {
      const r = await runCommandBuffer(cmd, args, { timeoutMs: 3_000 });
      if (r.code === 0 && r.stdout.length > 0) {
        return r.stdout.toString("utf8");
      }
    } catch {
      // continue
    }
  }
  return undefined;
}

/**
 * 使用系统默认图片查看器打开原图（非阻塞）。
 */
export function openImageInSystemViewer(absPath: string): boolean {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd.exe", ["/c", "start", "", absPath], {
        stdio: "ignore",
        detached: true,
        windowsHide: true
      });
      child.unref();
      return true;
    }
    if (process.platform === "darwin") {
      const child = spawn("open", [absPath], { stdio: "ignore", detached: true });
      child.unref();
      return true;
    }
    const child = spawn("xdg-open", [absPath], { stdio: "ignore", detached: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// ── 3. 轻量图片头尺寸解析（仅读头部字节，无像素解码开销） ───────────────────────

export function parseImageDimensions(
  buf: Buffer
): { width: number; height: number; mimeType?: ImageMediaType } | undefined {
  if (buf.length < 12) {
    return undefined;
  }

  // PNG: IHDR
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/png" };
    }
  }

  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    if (width > 0 && height > 0) {
      return { width, height, mimeType: "image/gif" };
    }
  }

  // JPEG: SOF
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset]!;
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 < buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) {
          return { width, height, mimeType: "image/jpeg" };
        }
      }
      offset += segLen;
    }
  }

  // WebP
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { width, height, mimeType: "image/webp" };
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) {
        return { width, height, mimeType: "image/webp" };
      }
    }
    if (chunk === "VP8L" && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height, mimeType: "image/webp" };
    }
  }

  return undefined;
}

/**
 * 清理 `.lincode/tmp/` 中超过指定天数的过期临时图片缓存（默认 7 天），静默容错不阻塞启动。
 */
export async function cleanupExpiredTempImages(
  cwd: string,
  workspaceStateDir = ".lincode",
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
  nowMs = Date.now()
): Promise<number> {
  const tmpDir = resolve(cwd, workspaceStateDir, "tmp");
  let entries: string[];
  try {
    entries = await readdir(tmpDir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const name of entries) {
    const ext = extname(name).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      continue;
    }
    const fullPath = join(tmpDir, name);
    try {
      const st = await stat(fullPath);
      if (st.isFile() && nowMs - st.mtimeMs > maxAgeMs) {
        await unlink(fullPath);
        removed += 1;
      }
    } catch {
      // 忽略单个文件权限或并发删除异常
    }
  }
  return removed;
}

/**
 * 构建路径型图片待发附件视图：
 * - 若图片位于工作区内，直接保留其工作区相对路径；
 * - 若图片位于工作区外（如桌面/下载目录拖入），自动安全缓存到 `.lincode/tmp/`；
 * - 附件 `part` 仅保存轻量路径引用（`source.type === "path"`），发送时由 `materializeAttachments` 物化为图像块。
 */
export async function createStagedImageAttachment(params: {
  id: string;
  index: number;
  absPath: string;
  cwd: string;
  workspaceStateDir?: string | undefined;
  mimeType: ImageMediaType;
  label?: string | undefined;
}): Promise<StagedAttachmentView> {
  const resolvedRoot = resolve(params.cwd);
  const resolvedSrc = resolve(params.absPath);
  const rawRel = relative(resolvedRoot, resolvedSrc);
  const insideWorkspace =
    rawRel !== "" && !rawRel.startsWith("..") && !isAbsolute(rawRel);

  let finalAbs = resolvedSrc;
  let finalRel: string;
  if (insideWorkspace) {
    finalRel = rawRel.replace(/\\/g, "/");
  } else {
    const ext = extname(resolvedSrc).toLowerCase() || MIME_TO_EXT[params.mimeType];
    const stem = basename(resolvedSrc, extname(resolvedSrc))
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .slice(0, 32);
    const cacheName = `${stem || "image"}-${Date.now().toString(36)}${ext}`;
    finalRel = join(params.workspaceStateDir ?? ".lincode", "tmp", cacheName).replace(/\\/g, "/");
    finalAbs = await resolveSafeWritePath(params.cwd, finalRel);
    await mkdir(dirname(finalAbs), { recursive: true });
    await copyFile(resolvedSrc, finalAbs);
  }

  const st = await stat(finalAbs);
  // 仅读取文件头部解析尺寸（JPEG SOF 可能在 EXIF 后，取前 64KB 即可）
  const headBuf = await readFile(finalAbs);
  const dims = parseImageDimensions(headBuf.subarray(0, Math.min(headBuf.length, 65_536)));
  const filename = basename(finalAbs);

  const part: ContentPart = {
    type: "file",
    filename,
    mimeType: params.mimeType,
    source: { type: "path", path: finalRel },
    sizeBytes: st.size
  };

  return {
    id: params.id,
    index: params.index,
    label: params.label ?? filename,
    isImage: true,
    absPath: finalAbs,
    relPath: finalRel,
    mimeType: params.mimeType,
    sizeBytes: st.size,
    width: dims?.width,
    height: dims?.height,
    part
  };
}
