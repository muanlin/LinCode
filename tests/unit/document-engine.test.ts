/**
 * LinCode - v1.4.0 零依赖 ZIP/OOXML 引擎、文档工具插件、@file 多模态引用、
 * CLI -i/-f 参数与 Web 安全下载端点单元测试
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZipBuffer, readZipBuffer } from "../../src/core/shared/zip-archive.ts";
import {
  extractDocxMarkdown,
  extractXlsxMarkdown,
  generateDocxBuffer,
  generateXlsxBuffer
} from "../../src/core/shared/ooxml.ts";
import {
  detectHeadlessBrowser,
  extractPdfTextBestEffort,
  renderHtmlToPdf,
  renderMarkdownToPrintHtml
} from "../../src/tools/document-pdf.ts";
import { extractPdfTextFromBuffer } from "../../src/core/shared/pdf-text.ts";
import { createPathAttachments, materializeAttachments } from "../../src/context/attachments.ts";
import { parseBootstrapCliArgs } from "../../src/config/cli-args.ts";
import { buildAtFileContextHint, extractAtFileAttachments } from "../../src/context/project-memory.ts";
import { startFromAppConfig } from "../../src/bootstrap.ts";
import {
  AgentRunnerKey,
  ModelProviderKey,
  ToolExecutorKey,
  WebServerServiceKey
} from "../../src/contracts/services.ts";
import { PLUGIN_API_VERSION } from "../../src/contracts/plugin.ts";
import type { MockModelProvider } from "../../src/model/mock-provider.ts";
import type { ToolArtifact } from "../../src/contracts/tool.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

test("v1.4.0 文档读写引擎与全端附件闭环", async (t) => {
  await t.test("1. 零依赖 ZIP 归档支持中文文件名回环并拦截 ZIP Bomb 超限", () => {
    const zip = createZipBuffer([
      { name: "文档/说明.txt", data: "你好 LinCode OOXML 引擎" },
      { name: "data/empty.txt", data: "" }
    ]);
    const files = readZipBuffer(zip);
    assert.equal(files.get("文档/说明.txt")?.toString("utf8"), "你好 LinCode OOXML 引擎");
    assert.equal(files.get("data/empty.txt")?.toString("utf8"), "");

    assert.throws(
      () => readZipBuffer(zip, { maxTotalUncompressedBytes: 8 }),
      /超出安全上限/
    );
  });

  await t.test("2. 纯 TS OOXML 引擎 .docx / .xlsx 生成与读回回环（含原生 Excel 公式）", () => {
    const md = [
      "# 电路评审报告",
      "",
      "本报告包含 **关键结论** 与 `3.3V` 电源规范。",
      "",
      "## 物料清单",
      "",
      "| 编号 | 器件 | 数量 |",
      "| --- | --- | --- |",
      "| U1 | ESP32-S3 | 1 |",
      "| R1 | 10k 0402 | 4 |"
    ].join("\n");

    const docxBuf = generateDocxBuffer({ title: "电路评审报告", markdown: md });
    assert.equal(docxBuf.subarray(0, 2).toString("ascii"), "PK");
    const extractedDocx = extractDocxMarkdown(docxBuf);
    assert.match(extractedDocx, /# 电路评审报告/);
    assert.match(extractedDocx, /ESP32-S3/);
    assert.match(extractedDocx, /\|\s*U1\s*\|\s*ESP32-S3\s*\|\s*1\s*\|/);

    const xlsxBuf = generateXlsxBuffer({
      sheets: [
        {
          name: "BOM清单",
          headers: ["位号", "单价", "数量", "小计"],
          rows: [
            ["U1", 12.5, 2, "=B2*C2"],
            ["R1", 0.05, 10, "=B3*C3"],
            ["合计", null, "=SUM(C2:C3)", "=SUM(D2:D3)"]
          ]
        }
      ]
    });
    assert.equal(xlsxBuf.subarray(0, 2).toString("ascii"), "PK");
    const extractedXlsx = extractXlsxMarkdown(xlsxBuf);
    assert.match(extractedXlsx, /## Sheet: BOM清单/);
    assert.match(extractedXlsx, /U1/);
    assert.match(extractedXlsx, /=B2\*C2/);
    assert.match(extractedXlsx, /=SUM\(D2:D3\)/);
  });

  await t.test("3. @file 引用自动提取图片为多模态附件，并自动解包 .docx/.xlsx 为文本上下文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lincode-at-mm-"));
    try {
      writeFileSync(join(dir, "board.png"), TINY_PNG);
      writeFileSync(
        join(dir, "spec.docx"),
        generateDocxBuffer({ markdown: "# 硬件规格\n\n输入电压 5V USB-C。" })
      );

      const hint = await buildAtFileContextHint(dir, "请看 @board.png 和 @spec.docx");
      assert.ok(hint);
      assert.match(hint, /输入电压 5V USB-C/);
      assert.doesNotMatch(hint, /已跳过二进制文件/);

      const mmParts = await extractAtFileAttachments(dir, "请看 @board.png 和 @spec.docx");
      assert.equal(mmParts.length, 1);
      assert.equal(mmParts[0]?.type, "file");
      if (mmParts[0]?.type === "file") {
        assert.equal(mmParts[0].filename, "board.png");
      }

      // 端到端验证 agent-loop 把 @board.png 真正物化为 image base64 发往模型
      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "model-mock", config: { replies: ["已收到原理图截图与规格文档"] } },
            { id: "policy-readonly" },
            { id: "tools" },
            { id: "session-memory" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );
      try {
        const runner = runtime.getService(AgentRunnerKey);
        const mock = runtime.getService(ModelProviderKey) as MockModelProvider;
        const turn = await runner.runTurn("请分析 @board.png 和 @spec.docx");
        assert.equal(turn.status, "completed");

        const sent = mock.recordedRequests[0]!.messages;
        const userMsg = sent.find((m) => m.role === "user");
        assert.ok(userMsg?.parts?.some((p) => p.type === "image"));
        const sysText = sent.filter((m) => m.role === "system").map((m) => m.content).join("\n");
        assert.match(sysText, /输入电压 5V USB-C/);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await t.test("4. CLI 参数支持可重复 -i/--image 与 -f/--file", () => {
    const parsed = parseBootstrapCliArgs([
      "-p",
      "生成汇总报告",
      "-i",
      "a.png",
      "--image=b.jpg",
      "-f",
      "spec.docx",
      "--file",
      "bom.xlsx"
    ]);
    assert.equal(parsed.print, true);
    assert.equal(parsed.prompt, "生成汇总报告");
    assert.deepEqual(parsed.images, ["a.png", "b.jpg"]);
    assert.deepEqual(parsed.files, ["spec.docx", "bom.xlsx"]);
  });

  await t.test("5. tool-document 插件端到端导出/读取、Artifact 事件与 Web 安全下载端点", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lincode-doc-plugin-"));
    try {
      writeFileSync(join(dir, ".env"), "SECRET=never-leak\n", "utf8");
      const runtime = await startFromAppConfig(
        {
          plugins: [
            { id: "model-mock", config: { replies: ["OK"] } },
            { id: "mode-manager", config: { defaultMode: "build", defaultPermission: "allow-all" } },
            { id: "policy-mode", config: { rootDir: dir } },
            { id: "tools" },
            { id: "tool-document", config: { rootDir: dir, allowOfficeCom: false } },
            { id: "session-memory" },
            { id: "context-basic" },
            { id: "agent-loop", config: { rootDir: dir } },
            {
              id: "web-ui",
              config: { host: "127.0.0.1", port: 0, cwd: dir }
            }
          ]
        },
        { includeCli: false, silentLogger: true, rootDir: dir, persistPluginState: false }
      );

      try {
        const executor = runtime.getService(ToolExecutorKey);
        const createdArtifacts: ToolArtifact[] = [];
        await runtime.mount({
          plugin: {
            id: "test-artifact-observer",
            version: "1.0.0",
            apiVersion: PLUGIN_API_VERSION,
            activate(ctx) {
              ctx.on<{ artifacts: readonly ToolArtifact[] }>("agent:artifact:created", (ev) => {
                createdArtifacts.push(...ev.artifacts);
              });
            }
          }
        });

        // 导出 .docx 并验证触发富产物事件
        const expDocx = await executor.execute(
          {
            id: "c1",
            name: "export_document",
            rawArguments: JSON.stringify({
              path: "out/report.docx",
              title: "测试报告",
              content: "# 测试报告\n\n导出验证成功。"
            })
          },
          undefined
        );
        assert.equal(expDocx.ok, true);
        assert.equal(expDocx.artifacts?.length, 1);
        assert.equal(createdArtifacts.length, 1);
        assert.equal(createdArtifacts[0]?.path, "out/report.docx");

        // 读回 .docx
        const readBack = await executor.execute(
          {
            id: "c2",
            name: "read_document",
            rawArguments: JSON.stringify({ path: "out/report.docx" })
          },
          undefined
        );
        assert.equal(readBack.ok, true);
        assert.match(readBack.output, /导出验证成功/);

        // 导出 .xlsx（含公式）并读回
        const expXlsx = await executor.execute(
          {
            id: "c3",
            name: "export_document",
            rawArguments: JSON.stringify({
              path: "out/bom.xlsx",
              sheets: [
                {
                  name: "BOM",
                  headers: ["器件", "数量"],
                  rows: [
                    ["MCU", 2],
                    ["合计", "=SUM(B2:B2)"]
                  ]
                }
              ]
            })
          },
          undefined
        );
        assert.equal(expXlsx.ok, true);

        // 验证 Web UI 下载端点（合法下载、无令牌 401、越界/敏感文件 403）
        const web = runtime.getService(WebServerServiceKey);
        const baseUrl = web.getInfo().url.replace(/\/$/, "");
        const token = web.getAuthToken();

        const unauthRes = await fetch(`${baseUrl}/api/files/download?path=out/report.docx`);
        assert.equal(unauthRes.status, 401);

        const secretRes = await fetch(`${baseUrl}/api/files/download?path=.env`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(secretRes.status, 403);

        const escapeRes = await fetch(`${baseUrl}/api/files/download?path=../package.json`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(escapeRes.status, 403);

        const okRes = await fetch(`${baseUrl}/api/files/download?path=out/report.docx`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        assert.equal(okRes.status, 200);
        assert.match(okRes.headers.get("content-disposition") ?? "", /attachment/);
        const downloadedBuf = Buffer.from(await okRes.arrayBuffer());
        assert.equal(downloadedBuf.subarray(0, 2).toString("ascii"), "PK");

        // 验证 Markdown -> 打印级 HTML 渲染（零脚本转义与表格结构，全平台离线确定性校验）
        const html = renderMarkdownToPrintHtml(
          "# PDF 实测\n\n| A | B |\n|---|---|\n| 1 | 中文 <script>x</script> |",
          "PDF 实测"
        );
        assert.match(html, /<h1>PDF 实测<\/h1>/);
        assert.match(html, /<table><thead>/);
        assert.doesNotMatch(html, /<script>/);

        // 本地桌面环境（非 CI 无头 Session 0）若检测到 Edge/Chrome，顺带实测生成真实 PDF、回读中文文本与附件解包
        if (!process.env["CI"] && detectHeadlessBrowser()) {
          const pdfPath = join(dir, "out", "real.pdf");
          const pdfRes = await renderHtmlToPdf(html, pdfPath, { timeoutMs: 25_000 });
          assert.ok(pdfRes.engine === "edge-headless" || pdfRes.engine === "chrome-headless");
          const pdfBytes = readFileSync(pdfPath);
          assert.equal(pdfBytes.subarray(0, 5).toString("ascii"), "%PDF-");
          assert.ok(pdfBytes.length > 1000);

          // 实测纯 Node CMap 解析器精准还原 Edge 生成 PDF 中的中英文文本
          const extracted = extractPdfTextFromBuffer(pdfBytes);
          assert.match(extracted, /PDF 实测/);
          assert.match(extracted, /中文/);

          // 实测 read_document 可直接读回该 PDF
          const readPdf = await executor.execute(
            {
              id: "c4",
              name: "read_document",
              rawArguments: JSON.stringify({ path: "out/real.pdf" })
            },
            undefined
          );
          assert.equal(readPdf.ok, true);
          assert.match(readPdf.output, /PDF 实测/);

          // 实测 materializeAttachments 自动将含文本 PDF 解包为纯文本块（防止 OpenAI 兼容接口 HTTP 400）
          const matPdf = await materializeAttachments(dir, createPathAttachments(["out/real.pdf"]));
          assert.equal(matPdf.length, 1);
          assert.equal(matPdf[0]?.type, "file");
          if (matPdf[0]?.type === "file") {
            assert.equal(matPdf[0].source.type, "text");
            if (matPdf[0].source.type === "text") {
              assert.match(matPdf[0].source.text, /PDF 实测/);
            }
          }

          // 实测 convert_document 在 allowOfficeCom=false 时将 .xlsx 自动通过 ooxml+browser 转为 .pdf
          const convXlsx = await executor.execute(
            {
              id: "c5",
              name: "convert_document",
              rawArguments: JSON.stringify({
                sourcePath: "out/bom.xlsx",
                targetPath: "out/bom.pdf",
                engine: "browser"
              })
            },
            undefined
          );
          assert.equal(convXlsx.ok, true);
          assert.match(convXlsx.output, /ooxml\+/);
          const bomPdfText = await extractPdfTextBestEffort(join(dir, "out", "bom.pdf"));
          assert.match(bomPdfText.text, /MCU/);
        }

        // 离线确定性测试：纯 Node /ToUnicode CMap PDF 解码（beginbfchar + beginbfrange）与 .pptx -> .md 转换
        const cmapStream = [
          "1 begincodespacerange",
          "<0000> <FFFF>",
          "endcodespacerange",
          "2 beginbfchar",
          "<0001> <4E2D>",
          "<0002> <6587>",
          "endbfchar",
          "1 beginbfrange",
          "<0010> <0011> <0041>",
          "endbfrange"
        ].join("\n");
        const contentStream = "BT /F1 12 Tf 1 0 0 1 10 20 Tm <00010002> Tj 0 -16 Td <00100011> Tj ET";
        const syntheticPdf = Buffer.from(
          [
            "%PDF-1.4",
            "1 0 obj << /Type /Page /Resources << /Font << /F1 2 0 R >> >> /Contents 4 0 R >> endobj",
            "2 0 obj << /Type /Font /Subtype /Type0 /ToUnicode 3 0 R >> endobj",
            `3 0 obj << /Length ${cmapStream.length} >>\nstream\n${cmapStream}\nendstream\nendobj`,
            `4 0 obj << /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj`,
            "%%EOF"
          ].join("\n"),
          "latin1"
        );
        const syntheticText = extractPdfTextFromBuffer(syntheticPdf);
        assert.equal(syntheticText, "中文\nAB");

        // 回归测试：含截断大流、CR-only stream 与畸形 TJ 反斜杠序列的 PDF 不应发生正则回溯卡死
        const hugeTruncated = "X".repeat(300_000);
        const backslashStorm = `[${"\\".repeat(48)} no-close`;
        const crContent = `BT /F1 12 Tf ${backslashStorm} (Supply 2V-15V) Tj ET`;
        const adversarialPdf = Buffer.from(
          [
            "%PDF-1.4",
            `1 0 obj << /Length ${hugeTruncated.length} >>\nstream\n${hugeTruncated}\nendobj`,
            `2 0 obj << /Length ${crContent.length} >>\rstream\r${crContent}\rendstream\rendobj`,
            "%%EOF"
          ].join("\n"),
          "latin1"
        );
        const started = Date.now();
        const adversarialText = extractPdfTextFromBuffer(adversarialPdf);
        assert.ok(Date.now() - started < 2000, "异常 PDF 解析耗时过长，疑似发生正则回溯");
        assert.match(adversarialText, /Supply 2V-15V/);

        // .pptx -> .md 转换测试
        const samplePptx = createZipBuffer([
          {
            name: "ppt/slides/slide1.xml",
            data:
              '<?xml version="1.0" encoding="UTF-8"?>' +
              '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
              "<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>路线图演示页</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"
          }
        ]);
        writeFileSync(join(dir, "deck.pptx"), samplePptx);
        const convPptx = await executor.execute(
          {
            id: "c6",
            name: "convert_document",
            rawArguments: JSON.stringify({ sourcePath: "deck.pptx", targetPath: "out/deck.md" })
          },
          undefined
        );
        assert.equal(convPptx.ok, true);
        assert.match(readFileSync(join(dir, "out", "deck.md"), "utf8"), /路线图演示页/);
      } finally {
        await runtime.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
