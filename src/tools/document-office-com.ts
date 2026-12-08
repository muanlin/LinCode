/**
 * LinCode - Windows 本机 Office (Word / Excel) 受控 COM 桥接
 *
 * 定位：可选高保真增强与兜底引擎（仅在 Windows 下可用），适用于：
 * 1. 将已有复杂 `.docx` / `.doc` / `.xlsx` / `.xls` 模板高保真导出为 `.pdf`；
 * 2. 将旧版二进制 `.doc` / `.xls` 转换为现代 `.docx` / `.xlsx` 或提取纯文本。
 *
 * 安全与稳定性护栏：
 * - 所有文件路径仅通过子进程环境变量传入，杜绝 PowerShell 命令注入；
 * - 强制 `Visible = $false`、`DisplayAlerts = 0`、`AutomationSecurity = 3`（彻底禁止宏）；
 * - `try/finally` 内严格 Close + Quit + ReleaseComObject，并叠加超时强杀防僵尸进程。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type OfficeComApp = "word" | "excel";

export interface OfficeComOptions {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

const DEFAULT_COM_TIMEOUT_MS = 35_000;

const WORD_CONVERT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$inPath = $env:LINCODE_OFFICE_IN
$outPath = $env:LINCODE_OFFICE_OUT
$fmt = [int]$env:LINCODE_OFFICE_FMT
$beforePids = @(Get-Process -Name WINWORD -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$spawnedPids = @()
$word = $null
$doc = $null
try {
  $word = New-Object -ComObject Word.Application
  $spawnedPids = @(Get-Process -Name WINWORD -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id | Where-Object { $_ -notin $beforePids })
  $word.Visible = $false
  $word.DisplayAlerts = 0
  $word.AutomationSecurity = 3
  $word.ScreenUpdating = $false
  $doc = $word.Documents.Open($inPath, $false, $true, $false, '', '', $false, '', '', 0, 0, $false, $false, 0, $true)
  $doc.SaveAs([ref]$outPath, [ref]$fmt)
} finally {
  if ($doc -ne $null) {
    try { $doc.Saved = $true } catch {}
    try { $doc.Close($false) } catch {}
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($doc) } catch {}
  }
  if ($word -ne $null) {
    try { $word.Quit($false) } catch {}
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($word) } catch {}
  }
  foreach ($p in $spawnedPids) {
    try {
      $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
      if ($proc -ne $null) {
        if (-not $proc.WaitForExit(1500)) {
          Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
        }
      }
    } catch {}
  }
}
`;

const EXCEL_CONVERT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$inPath = $env:LINCODE_OFFICE_IN
$outPath = $env:LINCODE_OFFICE_OUT
$mode = $env:LINCODE_OFFICE_MODE
$beforePids = @(Get-Process -Name EXCEL -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$spawnedPids = @()
$excel = $null
$wb = $null
try {
  $excel = New-Object -ComObject Excel.Application
  $spawnedPids = @(Get-Process -Name EXCEL -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id | Where-Object { $_ -notin $beforePids })
  $excel.Visible = $false
  $excel.DisplayAlerts = $false
  $excel.AutomationSecurity = 3
  $excel.EnableEvents = $false
  $excel.AskToUpdateLinks = $false
  $excel.ScreenUpdating = $false
  $excel.AlertBeforeOverwriting = $false
  $wb = $excel.Workbooks.Open($inPath, 0, $true)
  if ($mode -eq 'pdf') {
    $wb.ExportAsFixedFormat(0, $outPath)
  } elseif ($mode -eq 'xlsx') {
    $wb.SaveAs($outPath, 51)
  } else {
    throw "Unsupported Excel COM mode: $mode"
  }
} finally {
  if ($wb -ne $null) {
    try { $wb.Saved = $true } catch {}
    try { $wb.Close($false) } catch {}
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($wb) } catch {}
  }
  if ($excel -ne $null) {
    try { $excel.Quit() } catch {}
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($excel) } catch {}
  }
  foreach ($p in $spawnedPids) {
    try {
      $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
      if ($proc -ne $null) {
        if (-not $proc.WaitForExit(1500)) {
          Stop-Process -Id $p -Force -ErrorAction SilentlyContinue
        }
      }
    } catch {}
  }
}
`;

function runPowerShellCom(
  script: string,
  envOverrides: Record<string, string>,
  options: OfficeComOptions = {}
): Promise<void> {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("Office COM 引擎仅支持 Windows 平台"));
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_COM_TIMEOUT_MS;
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new Error("Office COM 任务已取消"));
      return;
    }

    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
      {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...envOverrides }
      }
    );

    const stderrChunks: Buffer[] = [];
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const killChild = (): void => {
      try {
        if (child.pid !== undefined) {
          spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
            stdio: "ignore",
            windowsHide: true
          }).unref();
        }
        child.kill();
      } catch {
        // 忽略已结束子进程
      }
    };

    const onAbort = (): void => {
      killChild();
      finish(() => rejectPromise(new Error("Office COM 任务被用户取消")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finish(() => rejectPromise(new Error(`Office COM 执行超时 (${timeoutMs}ms)，已中止进程`)));
    }, timeoutMs);

    child.on("error", (err) => {
      finish(() => rejectPromise(err));
    });

    child.on("close", (code) => {
      if (code === 0) {
        finish(() => resolvePromise());
      } else {
        const errText = Buffer.concat(stderrChunks).toString("utf8").trim().slice(0, 400);
        finish(() =>
          rejectPromise(
            new Error(
              `Office COM 执行失败 (exit=${code ?? -1})，请确认已安装桌面版 Microsoft Office: ${errText}`
            )
          )
        );
      }
    });
  });
}

/**
 * 调用 Windows Microsoft Word COM 将 `.doc` / `.docx` / `.rtf` / `.html` 高保真转换为 `.pdf` 或 `.docx`。
 */
export async function convertWithWordCom(
  inputAbsPath: string,
  outputAbsPath: string,
  targetFormat: "pdf" | "docx" | "txt",
  options: OfficeComOptions = {}
): Promise<void> {
  const wdFormat = targetFormat === "pdf" ? "17" : targetFormat === "docx" ? "16" : "7";
  const absIn = resolve(inputAbsPath);
  const absOut = resolve(outputAbsPath);
  await runPowerShellCom(
    WORD_CONVERT_SCRIPT,
    {
      LINCODE_OFFICE_IN: absIn,
      LINCODE_OFFICE_OUT: absOut,
      LINCODE_OFFICE_FMT: wdFormat
    },
    options
  );
  if (!existsSync(absOut)) {
    throw new Error("Word COM 转换完成但未生成目标文件");
  }
}

/**
 * 调用 Windows Microsoft Excel COM 将 `.xls` / `.xlsx` 高保真转换为 `.pdf` 或 `.xlsx`。
 */
export async function convertWithExcelCom(
  inputAbsPath: string,
  outputAbsPath: string,
  targetFormat: "pdf" | "xlsx",
  options: OfficeComOptions = {}
): Promise<void> {
  const absIn = resolve(inputAbsPath);
  const absOut = resolve(outputAbsPath);
  await runPowerShellCom(
    EXCEL_CONVERT_SCRIPT,
    {
      LINCODE_OFFICE_IN: absIn,
      LINCODE_OFFICE_OUT: absOut,
      LINCODE_OFFICE_MODE: targetFormat
    },
    options
  );
  if (!existsSync(absOut)) {
    throw new Error("Excel COM 转换完成但未生成目标文件");
  }
}

/**
 * 通过 Word/Excel COM 将旧版 `.doc` / `.xls` 转换为临时现代 OOXML Buffer（供统一读取提取）。
 */
export async function convertLegacyOfficeToModernBuffer(
  inputAbsPath: string,
  kind: "doc" | "xls",
  options: OfficeComOptions = {}
): Promise<Buffer> {
  const tempDir = await mkdtemp(join(tmpdir(), "lincode-office-"));
  const outName = kind === "doc" ? "converted.docx" : "converted.xlsx";
  const outPath = join(tempDir, outName);
  try {
    if (kind === "doc") {
      await convertWithWordCom(inputAbsPath, outPath, "docx", options);
    } else {
      await convertWithExcelCom(inputAbsPath, outPath, "xlsx", options);
    }
    return await readFile(outPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
