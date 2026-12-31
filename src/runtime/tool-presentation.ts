/**
 * LinCode - 工具声明式展示契约解析器 (tool-presentation)
 *
 * 在服务端安全执行 ToolMetadata.presentation 钩子并生成兜底错误摘要，
 * 避免下游插件 formatStart/formatEnd 抛错影响主循环。
 */

import type {
  ToolActionCategory,
  ToolDefinition,
  ToolDisplaySnapshot,
  ToolResult,
  ToolVisibility
} from "../contracts/tool.ts";

const BUILTIN_PLUMBING_TOOLS = new Set([
  "discover_tools",
  "read_tool_output",
  "update_plan"
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseArgsObject(rawArguments: string): Record<string, unknown> | undefined {
  if (!rawArguments || rawArguments.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawArguments);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* 忽略非 JSON 或截断参数 */
  }
  return undefined;
}

function defaultToolVisibility(toolName: string): ToolVisibility {
  if (
    BUILTIN_PLUMBING_TOOLS.has(toolName) ||
    /_tool_search$|_decision_log$|_workflow_stage$/i.test(toolName)
  ) {
    return "plumbing";
  }
  if (
    /^(read_|list_|glob|grep|search_|find_|fetch_|view_|lsp_)/i.test(toolName) ||
    /_search$/i.test(toolName)
  ) {
    return "secondary";
  }
  return "primary";
}

function defaultToolCategory(toolName: string): ToolActionCategory {
  if (/^(edit|write|create|patch|delete|remove|save|modify)_/i.test(toolName)) {
    return "edit";
  }
  if (/(shell|command|exec|terminal|bash)/i.test(toolName)) {
    return "command";
  }
  if (/(subagent|delegate|^agent_)/i.test(toolName)) {
    return "agent";
  }
  if (toolName === "update_plan" || toolName === "task_plan") {
    return "plan";
  }
  if (/workflow/i.test(toolName)) {
    return "workflow";
  }
  if (
    /^(read_|list_|glob|grep|search_|find_|fetch_|view_|lsp_)/i.test(toolName) ||
    /_search$/i.test(toolName)
  ) {
    return "search";
  }
  return "other";
}

function pickSubtitleFromTargetKeys(
  args: Record<string, unknown> | undefined,
  targetKeys: readonly string[] | undefined
): string | undefined {
  if (!args || !targetKeys || targetKeys.length === 0) {
    return undefined;
  }
  const parts: string[] = [];
  for (const key of targetKeys) {
    const val = args[key];
    if (typeof val === "string") {
      const clean = val.replace(/\s+/g, " ").trim();
      if (!clean || UUID_RE.test(clean) || clean.length > 96) continue;
      parts.push(clean);
    } else if (typeof val === "number" || typeof val === "boolean") {
      parts.push(String(val));
    }
    if (parts.length >= 2) break;
  }
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function extractFirstLineErrorSummary(
  result: ToolResult,
  normalizedOutput: string,
  maxChars = 140
): string | undefined {
  if (result.ok) {
    return undefined;
  }
  const outcomeMsg = result.outcome?.message;
  if (typeof outcomeMsg === "string" && outcomeMsg.trim() !== "") {
    return outcomeMsg.replace(/\s+/g, " ").trim().slice(0, maxChars);
  }
  const lines = normalizedOutput.split(/\r?\n/);
  for (const line of lines) {
    const clean = line.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
  }
  return undefined;
}

export function resolveToolStartDisplay(
  def: ToolDefinition | undefined,
  toolName: string,
  rawArguments: string
): {
  visibility: ToolVisibility;
  category: ToolActionCategory;
  display?: ToolDisplaySnapshot | undefined;
} {
  const pres = def?.metadata?.presentation;
  const visibility = pres?.visibility ?? defaultToolVisibility(toolName);
  const category = pres?.category ?? defaultToolCategory(toolName);
  const parsedArgs = parseArgsObject(rawArguments);

  let display: ToolDisplaySnapshot | undefined;
  if (pres?.formatStart && parsedArgs) {
    try {
      const custom = pres.formatStart(parsedArgs);
      if (custom && typeof custom.title === "string" && custom.title.trim() !== "") {
        display = custom;
      }
    } catch {
      /* 下游展示钩子异常不得中断工具执行 */
    }
  }
  if (!display && pres?.label) {
    const subtitle = pickSubtitleFromTargetKeys(parsedArgs, pres.targetKeys);
    display = {
      title: pres.label,
      ...(subtitle ? { subtitle } : {})
    };
  }
  return {
    visibility,
    category,
    ...(display ? { display } : {})
  };
}

export function resolveToolEndDisplay(
  def: ToolDefinition | undefined,
  toolName: string,
  rawArguments: string,
  result: ToolResult,
  normalizedOutput: string
): {
  visibility: ToolVisibility;
  category: ToolActionCategory;
  display?: Partial<ToolDisplaySnapshot> | undefined;
  errorSummary?: string | undefined;
} {
  const pres = def?.metadata?.presentation;
  const visibility = pres?.visibility ?? defaultToolVisibility(toolName);
  const category = pres?.category ?? defaultToolCategory(toolName);
  const parsedArgs = parseArgsObject(rawArguments);
  const errorSummary = extractFirstLineErrorSummary(result, normalizedOutput);

  let display: Partial<ToolDisplaySnapshot> | undefined;
  if (pres?.formatEnd && parsedArgs) {
    try {
      const custom = pres.formatEnd(parsedArgs, result);
      if (custom && typeof custom === "object") {
        display = custom;
      }
    } catch {
      /* 下游展示钩子异常不得中断工具执行 */
    }
  }
  if (!result.ok && errorSummary && (!display || !display.summary)) {
    display = { ...(display ?? {}), summary: errorSummary };
  }
  return {
    visibility,
    category,
    ...(display ? { display } : {}),
    ...(errorSummary ? { errorSummary } : {})
  };
}
