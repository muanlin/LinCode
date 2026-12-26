/**
 * LinCode - 编辑/写入后自动回显 LSP 诊断辅助
 *
 * 仅对代码扩展名触发，严格过滤为当前文件的 error 级别诊断（最多 10 条），
 * 并在异常或超时时静默降级，绝不阻塞主写盘流程。
 */

import { extname } from "node:path";
import type { LspDiagnosticsService } from "../contracts/services.ts";

export type PostEditDiagnosticsMode = "lsp-only" | "auto" | "off";

const MAX_REPORTED_ERRORS = 10;

const CODE_DIAGNOSTIC_EXTS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".cc",
  ".cxx",
  ".cs",
  ".java"
]);

export function parsePostEditDiagnosticsMode(raw: unknown): PostEditDiagnosticsMode {
  if (raw === undefined) {
    return "lsp-only";
  }
  if (raw === "lsp-only" || raw === "auto" || raw === "off") {
    return raw;
  }
  throw new Error(
    `配置格式非法: postEditDiagnostics 仅支持 'lsp-only' | 'auto' | 'off'，收到 '${String(raw)}'`
  );
}

function normalizeDiagPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export async function formatPostEditDiagnostics(
  relPath: string,
  lsp: LspDiagnosticsService | undefined,
  options?: {
    readonly mode?: PostEditDiagnosticsMode | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }
): Promise<string> {
  const mode = options?.mode ?? "lsp-only";
  if (!lsp || mode === "off" || options?.signal?.aborted) {
    return "";
  }
  if (!CODE_DIAGNOSTIC_EXTS.has(extname(relPath).toLowerCase())) {
    return "";
  }

  let res;
  try {
    res = await lsp.checkFile(relPath, {
      lspOnly: mode === "lsp-only",
      timeoutMs: options?.timeoutMs ?? 1_500,
      signal: options?.signal
    });
  } catch {
    return "";
  }

  const targetNorm = normalizeDiagPath(relPath);
  const errors = res.diagnostics.filter(
    (d) => d.severity === "error" && normalizeDiagPath(d.path) === targetNorm
  );
  if (errors.length === 0) {
    return "";
  }

  const shown = errors.slice(0, MAX_REPORTED_ERRORS).map((d) => {
    const code = d.code ? ` ${d.code}` : "";
    return `  ${d.path}:${d.line}:${d.column} [error${code}] ${d.message}`;
  });
  const extra =
    errors.length > MAX_REPORTED_ERRORS
      ? `\n  ... 其余 ${errors.length - MAX_REPORTED_ERRORS} 条错误已省略`
      : "";
  return `\n\n[自动诊断] 当前文件发现 ${errors.length} 条错误（请优先修复）：\n${shown.join("\n")}${extra}`;
}
