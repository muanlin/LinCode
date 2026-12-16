/**
 * TUI 图片粘贴、拖放路径识别、网页图片 URL 缓存与轻量胶囊栏单元测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  cleanupExpiredTempImages,
  createStagedImageAttachment,
  downloadImageUrlToWorkspace,
  extractPastedImagePath,
  extractPastedImageUrl,
  parseImageDimensions,
  type StagedAttachmentView
} from "../../src/plugins/cli-tui/image-paste.ts";
import { TuiRenderer, type TuiOutput } from "../../src/plugins/cli-tui/renderer.ts";
import { RawTuiInput } from "../../src/plugins/cli-tui/input.ts";

/** 构造最小合法 PNG 头（24 字节，含 1280x720 IHDR） */
function buildMinimalPngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function createFakeTtyOut(cols = 100, rows = 30): { out: TuiOutput; chunks: string[] } {
  const chunks: string[] = [];
  const out: TuiOutput = {
    isTTY: true,
    columns: cols,
    rows,
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    }
  };
  return { out, chunks };
}

describe("TUI 图片粘贴、网页图片缓存与轻量胶囊栏", () => {
  it("extractPastedImagePath 识别本地图片路径与拖拽格式，排除网页 URL 与普通文本", () => {
    assert.equal(extractPastedImagePath("C:\\Users\\demo\\shot.png"), "C:\\Users\\demo\\shot.png");
    assert.equal(extractPastedImagePath('"C:\\Users\\demo\\my pic.jpg"'), "C:\\Users\\demo\\my pic.jpg");
    assert.equal(extractPastedImagePath("& 'D:\\captures\\ui.webp'"), "D:\\captures\\ui.webp");
    assert.equal(extractPastedImagePath("https://example.com/a.png"), undefined);
    assert.equal(extractPastedImagePath("notes.txt"), undefined);
    assert.equal(extractPastedImagePath("line1.png\nline2.png"), undefined);
  });

  it("extractPastedImageUrl 识别网页图片直链与常见 CDN 格式参数", () => {
    assert.equal(
      extractPastedImageUrl("https://cdn.example.com/assets/hero.png"),
      "https://cdn.example.com/assets/hero.png"
    );
    assert.equal(
      extractPastedImageUrl("https://images.example.com/photo?id=1&format=webp"),
      "https://images.example.com/photo?id=1&format=webp"
    );
    assert.equal(extractPastedImageUrl("https://example.com/docs/readme"), undefined);
    assert.equal(extractPastedImageUrl("ftp://example.com/a.png"), undefined);
    assert.equal(extractPastedImageUrl("not a url"), undefined);
  });

  it("parseImageDimensions 仅凭文件头即可解析 PNG 尺寸", () => {
    const png = buildMinimalPngHeader(1280, 720);
    assert.deepEqual(parseImageDimensions(png), {
      width: 1280,
      height: 720,
      mimeType: "image/png"
    });
  });

  it("downloadImageUrlToWorkspace 将网页图片缓存至 .lincode/tmp 并返回工作区相对路径", async () => {
    const wsDir = await mkdtemp(join(tmpdir(), "lincode-webimg-"));
    try {
      const fakePng = buildMinimalPngHeader(640, 480);
      const fakeFetch = (async () =>
        new Response(new Uint8Array(fakePng), {
          status: 200,
          headers: { "content-type": "image/png" }
        })) as unknown as typeof fetch;

      const downloaded = await downloadImageUrlToWorkspace(
        "https://example.com/banner.png",
        wsDir,
        ".lincode",
        fakeFetch
      );
      assert.equal(downloaded.mimeType, "image/png");
      assert.ok(downloaded.relPath.startsWith(".lincode/tmp/banner-"));
      assert.ok(downloaded.relPath.endsWith(".png"));
      const st = await stat(downloaded.absPath);
      assert.equal(st.size, fakePng.length);
    } finally {
      await rm(wsDir, { recursive: true, force: true });
    }
  });

  it("createStagedImageAttachment 对工作区内图片保留路径，对工作区外拖入图片自动缓存至 .lincode/tmp", async () => {
    const wsDir = await mkdtemp(join(tmpdir(), "lincode-ws-"));
    const extDir = await mkdtemp(join(tmpdir(), "lincode-ext-"));
    try {
      const png = buildMinimalPngHeader(800, 600);
      const innerPath = join(wsDir, "assets-shot.png");
      const outerPath = join(extDir, "desktop-shot.png");
      await writeFile(innerPath, png);
      await writeFile(outerPath, png);

      const innerView = await createStagedImageAttachment({
        id: "att-1",
        index: 1,
        absPath: innerPath,
        cwd: wsDir,
        mimeType: "image/png"
      });
      assert.equal(innerView.relPath, "assets-shot.png");
      assert.equal(innerView.width, 800);
      assert.equal(innerView.height, 600);
      assert.equal(innerView.part.type, "file");
      assert.equal(innerView.part.source.type, "path");
      assert.equal(innerView.part.source.path, "assets-shot.png");

      const outerView = await createStagedImageAttachment({
        id: "att-2",
        index: 2,
        absPath: outerPath,
        cwd: wsDir,
        mimeType: "image/png"
      });
      assert.ok(outerView.relPath?.startsWith(".lincode/tmp/desktop-shot-"));
      assert.equal(outerView.part.type, "file");
      assert.equal(outerView.part.source.type, "path");
      assert.equal(outerView.part.source.path, outerView.relPath);
    } finally {
      await rm(wsDir, { recursive: true, force: true });
      await rm(extDir, { recursive: true, force: true });
    }
  });

  it("TuiRenderer 仅渲染清爽的图片名称胶囊，不输出模糊字符画缩略图", () => {
    const { out, chunks } = createFakeTtyOut(100, 30);
    const renderer = new TuiRenderer(out, true);
    renderer.renderBanner({
      modelName: "gpt-4o",
      cwd: "e:\\LinCode",
      toolNames: ["read_file"],
      sessionCount: 0
    });

    const att: StagedAttachmentView = {
      id: "att-1",
      index: 1,
      label: "Image #1",
      isImage: true,
      absPath: "e:\\LinCode\\.lincode\\tmp\\clip-1.png",
      relPath: ".lincode/tmp/clip-1.png",
      mimeType: "image/png",
      sizeBytes: 2048,
      width: 1280,
      height: 720,
      part: {
        type: "file",
        filename: "clip-1.png",
        mimeType: "image/png",
        source: { type: "path", path: ".lincode/tmp/clip-1.png" },
        sizeBytes: 2048
      }
    };

    chunks.length = 0;
    renderer.setStagedAttachments([att]);
    const joined = chunks.join("");
    assert.ok(joined.includes("Image #1"));
    assert.ok(joined.includes("1280×720"));
    assert.ok(joined.includes("点击看图"));
    assert.ok(!joined.includes("\x1b[38;2;"));
    renderer.dispose();
  });

  it("RawTuiInput 支持 Ctrl+V 贴图、本地路径与网页图片 URL 拦截及空输入退格移除附件", () => {
    const fakeStdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {}
    }) as unknown as NodeJS.ReadStream;
    let pasteShortcutCalled = 0;
    let backspaceEmptyCalled = 0;
    const intercepted: string[] = [];
    let currentBuf = "";

    const input = new RawTuiInput(fakeStdin, {
      onChange: (text) => {
        currentBuf = text;
      },
      onSubmit: () => {},
      onInterrupt: () => {},
      onScroll: () => {},
      onClear: () => {},
      isBusy: () => false,
      onPasteShortcut: () => {
        pasteShortcutCalled += 1;
      },
      onPasteText: (text) => {
        if (extractPastedImagePath(text) || extractPastedImageUrl(text)) {
          intercepted.push(text);
          return true;
        }
        return false;
      },
      onBackspaceEmpty: () => {
        backspaceEmptyCalled += 1;
        return true;
      }
    });
    input.start();

    fakeStdin.emit("data", Buffer.from("\x16"));
    assert.equal(pasteShortcutCalled, 1);

    fakeStdin.emit("data", Buffer.from("\x7f"));
    assert.equal(backspaceEmptyCalled, 1);

    fakeStdin.emit("data", Buffer.from("\x1b[200~https://example.com/a.png\x1b[201~"));
    fakeStdin.emit("data", Buffer.from("\x1b[200~C:\\tmp\\demo.png\x1b[201~"));
    assert.equal(intercepted.length, 2);
    assert.equal(currentBuf, "");

    fakeStdin.emit("data", Buffer.from("\x1b[200~hello world\x1b[201~"));
    assert.equal(currentBuf, "hello world");

    input.stop();
  });

  it("cleanupExpiredTempImages 仅清理过期临时图片，保留新图片与非图片文件", async () => {
    const ws = await mkdtemp(join(tmpdir(), "lincode-tmpclean-"));
    try {
      const tmpDir = join(ws, ".lincode", "tmp");
      await mkdir(tmpDir, { recursive: true });
      const oldImg = join(tmpDir, "old.png");
      const freshImg = join(tmpDir, "fresh.png");
      const keepTxt = join(tmpDir, "note.txt");
      await writeFile(oldImg, "old");
      await writeFile(freshImg, "fresh");
      await writeFile(keepTxt, "note");

      const now = Date.now();
      const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
      await utimes(oldImg, tenDaysAgo, tenDaysAgo);
      await utimes(keepTxt, tenDaysAgo, tenDaysAgo);

      const removed = await cleanupExpiredTempImages(ws, ".lincode", 7 * 24 * 60 * 60 * 1000, now);
      assert.equal(removed, 1);
      await assert.rejects(() => stat(oldImg));
      assert.equal(await readFile(freshImg, "utf-8"), "fresh");
      assert.equal(await readFile(keepTxt, "utf-8"), "note");
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});
