/**
 * LinCode - P22 Web 前端 ESM 辅助模块纯单元测试 (formatters.js)
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import * as esbuild from "esbuild";
import {
  annotateToolRetries,
  buildPluginCategories,
  buildThinkingSliderStops,
  buildToolCatalogSections,
  classifyToolAction,
  computeContextUsagePercent,
  computeUpdateProgressPercent,
  getDefaultThinkingLevel,
  groupPluginTools,
  resolveComposerModelDisplay,
  resolveEffectiveThinkingLevel,
  resolveUpdateProgressView,
  sanitizeAccentColor,
  deriveHistoricalSubagents,
  extractLegacyDispatchInfo,
  extractToolErrorSummary,
  filterModalItems,
  formatAgentUsage,
  formatApiKeyStatus,
  formatModelCapacity,
  formatProtocolLabel,
  overviewTotals,
  formatArgsPreview,
  formatExactTimestamp,
  formatModelDisplayName,
  formatRelativeTime,
  formatThinkingLabel,
  groupEntriesIntoTurns,
  isToolExpandable,
  isToolGroupCollapsed,
  mergeSlashCommandLists,
  resolveProviderModels,
  resolveToolDisplay,
  resolveToolVisibility,
  sortModelProviders,
  sortSessionsByTime,
  summarizeToolGroup,
  summarizeTurnProcess
  // @ts-expect-error 纯浏览器 ESM JS 模块，无 .d.ts 声明文件
} from "../../src/web/public/formatters.js";

test("插件页按实际注册的分组、名称和完整描述筛选工具", () => {
  const sample = { name: "demo_move", group: { id: "layout", label: "布局" }, summary: "移动器件", description: "移动到目标坐标" };
  const tools = [sample, { ...sample, name: "demo_scan", description: "查看" }];
  assert.equal(groupPluginTools(tools, "").get("layout").tools.length, 2);
  assert.deepEqual(groupPluginTools(tools, "布局 目标坐标").get("layout").tools, [sample]);
  assert.equal(groupPluginTools(tools, "LAYOUT demo_scan").size, 1);
  assert.equal(groupPluginTools([], "").size, 0);
});

test("插件分类动态聚合、下游自定义覆盖与安全配色过滤", () => {
  const builtinMap = { "tool-shell": "tools", "agent-loop": "core" };
  const basePlugins = [
    { id: "tool-shell", tools: ["shell"] },
    { id: "agent-loop", protected: true }
  ];
  const baseCats = buildPluginCategories(basePlugins, null, builtinMap);
  assert.deepEqual(baseCats.map((c: { id: string }) => c.id), ["tools", "core"]);

  const withCustom = [
    ...basePlugins,
    { id: "cad-bridge", category: "cad", categoryLabel: "CAD 扩展" }
  ];
  const customCats = buildPluginCategories(withCustom, null, builtinMap);
  assert.deepEqual(customCats.map((c: { id: string }) => c.id), ["cad", "tools", "core"]);
  assert.equal(customCats[0].label, "CAD 扩展");

  const overridden = buildPluginCategories(withCustom, {
    categories: [
      { id: "cad", label: "三维建模", title: "CAD 三维建模", color: "#ff8800", order: 50 },
      { id: "core", color: "javascript:alert(1)", order: 1 }
    ]
  }, builtinMap);
  assert.deepEqual(overridden.map((c: { id: string }) => c.id), ["core", "tools", "cad"]);
  assert.equal(overridden[0].color, "#8b5cf6");
  assert.equal(overridden[2].title, "CAD 三维建模");
  assert.equal(overridden[2].color, "#ff8800");
  assert.equal(sanitizeAccentColor("red"), null);
  assert.equal(sanitizeAccentColor("#abc"), "#abc");
});

test("通用工具目录：无前缀限制默认按 group 分组，并支持阶段映射", () => {
  const tools = [
    { name: "cad_box", group: { id: "solid", label: "实体建模" }, summary: "创建立方体", description: "生成参数化实体" },
    { name: "sim_run", group: { id: "analysis", label: "仿真分析" }, summary: "运行仿真", description: "执行求解" }
  ];
  const defaultSections = buildToolCatalogSections(tools, "");
  assert.deepEqual(defaultSections.map((s: { id: string }) => s.id), ["solid", "analysis"]);
  assert.equal(defaultSections[0].title, "实体建模");

  const staged = buildToolCatalogSections(tools, "", [
    { id: "modeling", title: "建模阶段", color: "#0ea5e9", groups: ["solid"] }
  ]);
  assert.deepEqual(staged.map((s: { id: string }) => s.id), ["modeling", "other"]);
  assert.equal(staged[0].tools[0].name, "cad_box");
  assert.equal(staged[1].tools[0].name, "sim_run");
});

test("用量区分零命中与未知缓存", () => {
  const usage = { promptTokens: 100, completionTokens: 5 };
  assert.match(formatAgentUsage({ usage }), /缓存未报告/);
  assert.match(formatAgentUsage({ usage: { ...usage, cachedPromptTokens: 0 } }), /命中 0 · 未命中 100/);
});

test("Overview 汇总本会话主模型和各轮子代理，结算覆盖进度，取消保留已知用量", () => {
  const state = { sessionId: "A", isRunning: true, sessionTotalTokens: 8000, turnStepTokens: 705,
    entries: [{ kind: "tool" }, { kind: "assistant" }], subagents: [
      { ownerSessionId: "A", status: "completed", progressTokens: 20, usage: { totalTokens: 30 }, toolCallsExecuted: 2 },
      { ownerSessionId: "A", status: "running", progressTokens: 40, toolCallsExecuted: 3 },
      { ownerSessionId: "B", status: "completed", usage: { totalTokens: 200 }, toolCallsExecuted: 8 }
    ] };
  assert.deepEqual(overviewTotals(state), { mainTokens: 8705, mainTools: 1, agentTokens: 70, agentTools: 5, partial: true });
  assert.equal(overviewTotals({ ...state, subagents: state.subagents.slice(0, 1) }).partial, false);
  assert.equal(overviewTotals({ ...state, isRunning: false, subagents: [{ status: "cancelled", progressTokens: 10, tokensPartial: true }] }).agentTokens, 10);
  assert.equal(overviewTotals({ contextTokens: 50000 }).mainTokens, 0);
  const receipt = { kind: "tool", subagentReceipt: { runId: "sub-abc12345", totalTokens: 25, toolCallsExecuted: 4 } };
  const saved = { entries: [receipt, receipt] };
  assert.equal(overviewTotals(saved).agentTokens, 25);
  assert.equal(overviewTotals({ ...saved, subagents: [{ runId: "sub-abc12345", toolCallsExecuted: 4 }] }).agentTools, 4);
});

test("P22 Web 前端 ESM 纯函数单元测试 (formatters.js)", () => {
  assert.equal(formatModelDisplayName("deepseek:deepseek-flash"), "DeepSeek-V4.1-Flash-1017");
  assert.equal(formatModelDisplayName("openai:gpt-4o-mini"), "GPT 4o Mini");
  assert.equal(formatModelDisplayName(""), "LinCode");

  assert.deepEqual(formatThinkingLabel("high"), { text: "高", isDefault: false });
  assert.deepEqual(formatThinkingLabel(undefined), { text: "默认", isDefault: true });

  const preview = formatArgsPreview(JSON.stringify({ path: "src/index.ts", text: "a".repeat(60) }));
  assert.match(preview, /path: src\/index\.ts/);
  assert.match(preview, /\.\.\./);

  const editDisplay = resolveToolDisplay({
    name: "edit_file",
    rawArguments: JSON.stringify({ path: "foo.ts", target: "oldLine", replacement: "newLine" }),
    argsPreview: "foo.ts"
  });
  assert.equal(editDisplay.headerArgs, "foo.ts");
  assert.equal(editDisplay.colorizeDiff, true);
  assert.equal(editDisplay.expandableText, "- oldLine\n+ newLine");

  assert.equal(
    isToolExpandable({ name: "edit_file", status: "ok", rawArguments: JSON.stringify({ path: "a", target: "x" }) }),
    true
  );
  assert.equal(isToolExpandable({ name: "edit_file", status: "running", rawArguments: "{}" }), false);

  const group3 = [{ callId: "c1" }, { callId: "c2" }, { callId: "c3" }];
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set()), true);
  assert.equal(isToolGroupCollapsed(group3, new Set(), new Set(["c1"])), false);

  const items = [
    { id: "h1", label: "Group", isHeader: true },
    { id: "m1", label: "DeepSeek-V4", description: "fast model" },
    { id: "m2", label: "Claude", description: "sonnet" }
  ];
  assert.equal(filterModalItems(items, "").length, 3);
  const filtered = filterModalItems(items, "fast");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, "m1");

  const merged = mergeSlashCommandLists([{ name: "custom-cmd", description: "扩展命令" }], "/hooks") as Array<{
    name: string;
  }>;
  assert.ok(merged.some((c) => c.name === "/hooks"));

  const now = Date.parse("2026-12-28T12:00:00.000Z");
  assert.equal(formatRelativeTime("2026-12-28T11:59:30.000Z", now), "刚刚");
  assert.equal(formatRelativeTime("2026-12-28T11:55:00.000Z", now), "5m");
  assert.equal(formatRelativeTime("2026-12-27T21:00:00.000Z", now), "15h");
  assert.equal(formatRelativeTime("2026-12-26T12:00:00.000Z", now), "2d");
  assert.equal(formatRelativeTime("2026-09-28T12:00:00.000Z", now), "3mo");
  assert.equal(formatRelativeTime("2025-12-28T12:00:00.000Z", now), "1y");
  assert.equal(formatRelativeTime("", now), "");
  assert.match(formatExactTimestamp("2026-12-28T12:00:00.000Z"), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);

  const sorted = sortSessionsByTime([
    { sessionId: "older", updatedAt: "2026-12-26T12:00:00.000Z", active: true },
    { sessionId: "newest", updatedAt: "2026-12-28T11:00:00.000Z", active: false },
    { sessionId: "middle", updatedAt: "2026-12-27T11:00:00.000Z", active: false }
  ]);
  assert.deepEqual(
    sorted.map((s: { sessionId: string }) => s.sessionId),
    ["newest", "middle", "older"]
  );
});

test("工具语义归类、聚合摘要与上下文占用圆环计算", () => {
  assert.equal(classifyToolAction("edit_file"), "edit");
  assert.equal(classifyToolAction("write_file"), "edit");
  assert.equal(classifyToolAction("shell"), "command");
  assert.equal(classifyToolAction("run_command"), "command");
  assert.equal(classifyToolAction("read_file"), "search");
  assert.equal(classifyToolAction("grep"), "search");
  assert.equal(classifyToolAction("dispatch_subagent"), "agent");
  assert.equal(classifyToolAction("update_plan"), "plan");
  assert.equal(classifyToolAction("custom_xyz"), "other");

  const singleEdit = summarizeToolGroup([
    { name: "edit_file", rawArguments: JSON.stringify({ path: "src/web/public/transcript.js" }), status: "ok", elapsedMs: 120 }
  ]);
  assert.equal(singleEdit.icon, "edit");
  assert.equal(singleEdit.label, "已编辑 transcript.js");
  assert.equal(singleEdit.errorCount, 0);

  const mixed = summarizeToolGroup([
    { name: "edit_file", rawArguments: JSON.stringify({ path: "a.ts" }), status: "ok", elapsedMs: 50 },
    { name: "edit_file", rawArguments: JSON.stringify({ path: "a.ts" }), status: "ok", elapsedMs: 50 },
    { name: "shell", rawArguments: JSON.stringify({ command: "npm test" }), status: "ok", elapsedMs: 200 },
    { name: "shell", rawArguments: JSON.stringify({ command: "git status" }), status: "error", elapsedMs: 100 }
  ]);
  assert.equal(mixed.icon, "edit");
  assert.equal(mixed.label, "已编辑 1 个文件，已运行 2 条命令");
  assert.equal(mixed.errorCount, 1);
  assert.equal(mixed.totalMs, 400);

  const running = summarizeToolGroup([
    { name: "read_file", rawArguments: JSON.stringify({ path: "src/a.ts" }), status: "ok" },
    { name: "shell", rawArguments: JSON.stringify({ command: "node test" }), status: "running" }
  ]);
  assert.equal(running.runningLabel, "正在运行命令…（已完成 1 项）");

  assert.deepEqual(computeContextUsagePercent({ contextTokens: 0, lastTokens: 0, maxContextTokens: 100000 }), {
    percent: 0,
    usedTokens: 0,
    maxTokens: 100000,
    remainingTokens: 100000,
    level: "normal"
  });
  assert.equal(computeContextUsagePercent({ contextTokens: 75000, maxContextTokens: 100000 }).level, "warn");
  assert.equal(computeContextUsagePercent({ contextTokens: 92000, maxContextTokens: 100000 }).level, "danger");
  assert.equal(computeContextUsagePercent({ contextTokens: 150000, maxContextTokens: 100000 }).percent, 100);
  assert.equal(computeContextUsagePercent({ contextTokens: 150000, maxContextTokens: 100000 }).remainingTokens, 0);

  assert.deepEqual(formatThinkingLabel("max"), { text: "超高", isDefault: false });
  assert.deepEqual(buildThinkingSliderStops(["disabled", "enabled"]), ["disabled", "enabled"]);
  assert.deepEqual(buildThinkingSliderStops(["disabled", "enabled", "high", "low", "max", "medium", "low"]), ["disabled", "low", "medium", "high", "max"]);
  assert.equal(getDefaultThinkingLevel(["disabled", "enabled", "low", "medium", "high", "max"]), "medium");
  assert.equal(getDefaultThinkingLevel(["disabled", "enabled"]), "enabled");
  assert.equal(resolveEffectiveThinkingLevel(null, ["disabled", "enabled", "low", "medium", "high", "max"]), "medium");
  assert.equal(resolveEffectiveThinkingLevel("enabled", ["disabled", "enabled", "low", "medium", "high", "max"]), "medium");
  assert.equal(resolveEffectiveThinkingLevel("high", ["disabled", "enabled", "low", "medium", "high", "max"]), "high");
  assert.equal(resolveEffectiveThinkingLevel("disabled", ["disabled", "enabled", "low", "medium", "high", "max"]), "disabled");
});

test("Web 前端 ESM 静态完整性守卫：零未定义标识符、零缺失导出与零失效 DOM ID", async () => {
  const publicDir = resolve(process.cwd(), "src/web/public");
  const jsFiles = readdirSync(publicDir)
    .filter((f) => f.endsWith(".js"))
    .map((f) => join(publicDir, f));

  const program = ts.createProgram(jsFiles, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"]
  });

  // 2300: Duplicate identifier, 2304: Cannot find name, 2305: Module has no exported member,
  // 2307: Cannot find module, 2364: Invalid assignment target, 2552: Did you mean, 2588: Cannot assign to const
  const fatalCodes = new Set([2300, 2304, 2305, 2307, 2364, 2552, 2588, 2613, 2614, 2662, 2663]);
  const violations: string[] = [];
  for (const d of [...program.getSyntacticDiagnostics(), ...ts.getPreEmitDiagnostics(program)]) {
    if (d.category !== ts.DiagnosticCategory.Error) continue;
    if (d.code >= 2000 && !fatalCodes.has(d.code)) continue;
    const pos = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
    const msg = ts.flattenDiagnosticMessageText(d.messageText, " ");
    violations.push(`${d.file?.fileName ?? "unknown"}:${pos ? pos.line + 1 : 0} [TS${d.code}] ${msg}`);
  }
  assert.deepEqual(violations, [], `Web 前端存在语法错误、未定义标识符或缺失导入:\n${violations.join("\n")}`);

  const appCode = readFileSync(join(publicDir, "app.js"), "utf8");
  const missingConfigureCalls: string[] = [];
  for (const file of jsFiles) {
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(/export function (configure\w+)\s*\(/g)) {
      if (!new RegExp(`\\b${m[1]!}\\s*\\(`).test(appCode)) {
        missingConfigureCalls.push(`${file} -> ${m[1]}`);
      }
    }
  }
  assert.deepEqual(missingConfigureCalls, [], `app.js 缺少以下模块的 configure* 装配调用:\n${missingConfigureCalls.join("\n")}`);

  const bundleResult = await esbuild.build({
    entryPoints: [join(publicDir, "app.js")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser"
  });
  assert.equal(bundleResult.errors.length, 0, `esbuild 浏览器打包校验失败: ${bundleResult.errors.map((e) => e.text).join("; ")}`);

  const routerCode = readFileSync(resolve(process.cwd(), "src/web/api-router.ts"), "utf8");
  const stylesDir = join(publicDir, "styles");
  const cssRelPaths = readdirSync(stylesDir)
    .filter((f) => f.endsWith(".css"))
    .map((f) => `styles/${f}`);
  const missingStatic = [
    ...readdirSync(publicDir).filter((f) => f.endsWith(".js")),
    ...cssRelPaths
  ].filter((rel) => !routerCode.includes(`"/${rel}"`));
  assert.deepEqual(missingStatic, [], `api-router.ts STATIC_FILES 缺少前端静态资源:\n${missingStatic.join("\n")}`);

  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!));
  const missingIds: string[] = [];
  for (const file of jsFiles) {
    const code = readFileSync(file, "utf8");
    for (const m of code.matchAll(/\$\("([^"]+)"\)/g)) {
      if (!htmlIds.has(m[1]!)) {
        missingIds.push(`${file} -> #${m[1]}`);
      }
    }
  }
  assert.deepEqual(missingIds, [], `Web 前端引用了 index.html 中不存在的 DOM ID:\n${missingIds.join("\n")}`);
});

test("Web 前端三栏布局契约：左右侧栏解耦且对话流与输入框共处居中列", () => {
  const publicDir = resolve(process.cwd(), "src/web/public");
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const stylesDir = join(publicDir, "styles");
  const css = readdirSync(stylesDir)
    .filter((f) => f.endsWith(".css"))
    .sort()
    .map((f) => readFileSync(join(stylesDir, f), "utf8"))
    .join("\n");

  assert.match(html, /class="chat-content-shell"[\s\S]*class="chat-conversation-column"[\s\S]*class="chat-body-stage"[\s\S]*class="dock-container"[\s\S]*id="right-resize-handle"[\s\S]*id="right-sidebar"/);
  assert.doesNotMatch(css, /\.right-sidebar\[data-active-tab="overview"\]/);
  assert.doesNotMatch(css, /body\.review-tab-overview\s+\.sidebar-resize-handle\.right-handle/);
  assert.doesNotMatch(css, /padding-right:\s*calc\(var\(--sidebar-width\)\s*\+/);
  assert.match(css, /\.timeline\s*\{[^}]*scrollbar-gutter:\s*stable both-edges;/);
});

test("Turn 三层叙事：commentary/final_answer 分层、plumbing 识别、旧 dispatch 默认折叠与历史 Agents 合并", () => {
  assert.equal(resolveToolVisibility({ name: "discover_tools" }), "plumbing");
  assert.equal(resolveToolVisibility({ name: "update_plan" }), "plumbing");
  assert.equal(resolveToolVisibility({ name: "eda_decision_log" }), "plumbing");
  assert.equal(resolveToolVisibility({ name: "read_file" }), "secondary");
  assert.equal(resolveToolVisibility({ name: "edit_file" }), "primary");
  assert.equal(resolveToolVisibility({ name: "custom_x", visibility: "plumbing" }), "plumbing");

  const legacy = extractLegacyDispatchInfo({
    name: "eda_design_workflow",
    rawArguments: JSON.stringify({
      runId: "6d25e8d8-48b3-4bb2-8be0-54ca516d4b1d",
      revision: 3,
      action: "layout-designer",
      direction: "执行紧凑双层板布局预检"
    })
  });
  assert.ok(legacy);
  assert.equal(legacy.title, "工作流 · layout-designer");
  assert.equal(legacy.subtitle, "Rev 3");
  assert.equal(legacy.detailBlock.defaultCollapsed, true);

  assert.equal(
    extractToolErrorSummary({ status: "error", fullOutput: "PRE009 间距不足\n详细堆栈..." }),
    "PRE009 间距不足"
  );

  const turns = groupEntriesIntoTurns([
    { kind: "user", text: "做板子" },
    { kind: "assistant", text: "先检查网表", phase: "commentary" },
    { kind: "tool", callId: "t1", name: "discover_tools", status: "ok", elapsedMs: 100 },
    { kind: "tool", callId: "t2", name: "eda_design_workflow", status: "error", elapsedMs: 2000 },
    { kind: "assistant", text: "最终结论如下", phase: "final_answer" },
    { kind: "artifact", toolName: "export", artifacts: [{ id: "a1", title: "gerber.zip" }] },
    { kind: "turn_summary", elapsedMs: 5000, summary: { status: "completed" } }
  ], false);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].hasFinalAnswer, true);
  assert.equal(turns[0].processEntries.length, 3);
  assert.equal(turns[0].finalEntries.length, 1);
  assert.equal(turns[0].artifacts.length, 1);
  assert.equal(turns[0].stats.toolCount, 2);
  assert.equal(turns[0].stats.plumbingCount, 1);
  assert.equal(turns[0].stats.errorCount, 1);
  assert.match(summarizeTurnProcess(turns[0]), /已完成工作过程/);
  assert.match(summarizeTurnProcess(turns[0]), /2 项操作/);
  assert.match(summarizeTurnProcess(turns[0]), /1 项异常/);

  const mergedRuns = deriveHistoricalSubagents(
    [
      {
        kind: "tool",
        subagentUsage: [
          { runId: "sub-11111111", role: "researcher", backend: "builtin", status: "completed", steps: 2, toolCallsExecuted: 3 },
          { runId: "sub-22222222", role: "old-run", backend: "builtin", status: "completed", steps: 1, toolCallsExecuted: 1 }
        ]
      }
    ],
    [{ runId: "sub-22222222", role: "live-run", backend: "builtin", status: "running", steps: 2, toolCallsExecuted: 2, ownerSessionId: "s1" }],
    "s1"
  );
  assert.equal(mergedRuns.length, 2);
  assert.equal(mergedRuns.find((r: { runId: string }) => r.runId === "sub-22222222").role, "live-run");

  const readRetries = annotateToolRetries([
    { name: "read_file", status: "ok" },
    { name: "read_file", status: "ok" }
  ]);
  assert.equal(readRetries[0].isRetry, false);
  assert.equal(readRetries[1].isRetry, false);

  const failedRetries = annotateToolRetries([
    { name: "eda_design_workflow", status: "error" },
    { name: "list_files", status: "error" },
    { name: "eda_design_workflow", status: "error" },
    { name: "eda_design_workflow", status: "ok" }
  ]);
  assert.equal(failedRetries[0].attempt, 1);
  assert.equal(failedRetries[0].isRetry, false);
  assert.equal(failedRetries[1].attempt, 1);
  assert.equal(failedRetries[1].isRetry, false);
  assert.equal(failedRetries[2].attempt, 2);
  assert.equal(failedRetries[2].isRetry, true);
  assert.equal(failedRetries[3].attempt, 3);
  assert.equal(failedRetries[3].isRetry, true);
});

test("更新进度计算、步骤视图与统一弹窗防冲突契约", () => {
  assert.equal(computeUpdateProgressPercent({ status: "idle" }), 0);
  assert.equal(computeUpdateProgressPercent({ status: "done" }), 100);
  assert.equal(computeUpdateProgressPercent({ status: "running", restarting: true }), 100);

  const checkView = resolveUpdateProgressView({
    status: "running",
    phase: "正在检查最新版本…",
    steps: [
      { id: "check", label: "检查版本", status: "in_progress" },
      { id: "download", label: "下载更新包", status: "pending" }
    ]
  });
  assert.equal(checkView.percent, 10);
  assert.equal(checkView.stepCounter, "步骤 1/2");

  const dlView = resolveUpdateProgressView({
    status: "running",
    percent: 50,
    phase: "正在下载…",
    steps: [
      { id: "check", label: "检查版本", status: "done" },
      { id: "download", label: "下载更新包", status: "in_progress", detail: "12.0 MB / 24.0 MB" },
      { id: "verify", label: "校验完整性", status: "pending" },
      { id: "install", label: "安装替换", status: "pending" },
      { id: "restart", label: "重启生效", status: "pending" }
    ]
  });
  assert.equal(dlView.percent, 43);
  assert.equal(dlView.stepCounter, "步骤 2/5");
  assert.equal(dlView.steps[1].detail, "12.0 MB / 24.0 MB");

  const errView = resolveUpdateProgressView({
    status: "error",
    error: "校验失败",
    steps: [
      { id: "check", label: "检查版本", status: "done" },
      { id: "download", label: "下载更新包", status: "done" },
      { id: "verify", label: "校验完整性", status: "error", detail: "SHA-256 不匹配" },
      { id: "install", label: "安装替换", status: "pending" },
      { id: "restart", label: "重启生效", status: "pending" }
    ]
  });
  assert.equal(errView.percent, 78);
  assert.equal(errView.headline, "校验失败");
  assert.equal(errView.stepCounter, "步骤 3/5");

  const publicDir = resolve(process.cwd(), "src/web/public");
  const modalEngineCode = readFileSync(join(publicDir, "modal-engine.js"), "utf8");
  const settingsCode = readFileSync(join(publicDir, "settings-panel.js"), "utf8");
  const modalsCode = readFileSync(join(publicDir, "modals.js"), "utf8");
  const updaterClientCode = readFileSync(join(publicDir, "updater-client.js"), "utf8");

  assert.match(modalEngineCode, /\$\("settings-modal"\)\?\.classList\.add\("hidden"\)/);
  assert.match(settingsCode, /hooks\.closeModal\(false\)/);
  assert.match(settingsCode, /resolveUpdateProgressView/);
  assert.match(settingsCode, /update-steps-list/);
  assert.match(settingsCode, /hooks\.startUpdaterFullUpdate/);
  assert.match(settingsCode, /hooks\.startUpdaterFrameworkUpdate/);
  assert.doesNotMatch(settingsCode, /post\(urls\.fullUrl/);
  assert.doesNotMatch(settingsCode, /post\(urls\.relyUrl/);
  assert.match(updaterClientCode, /hooks\.onOpenSettingsAbout\(\)/);
  assert.match(updaterClientCode, /settings-modal/);
  assert.doesNotMatch(updaterClientCode, /function renderUpdateModalBody/);
  assert.doesNotMatch(modalsCode, /function renderUpdateModalBody/);
});

test("模型适配器纯函数：providerKind 匹配、状态格式化与零折叠静态契约", () => {
  assert.equal(formatProtocolLabel("openai-completions"), "OpenAI 兼容");
  assert.equal(formatProtocolLabel("anthropic-messages"), "Anthropic Messages");
  assert.equal(formatProtocolLabel("google-generative-ai"), "Gemini API");
  assert.equal(formatProtocolLabel("custom-proto"), "custom-proto");

  assert.deepEqual(formatApiKeyStatus({ hasApiKey: false }), { text: "未配置", configured: false, tone: "" });
  assert.deepEqual(formatApiKeyStatus({ hasApiKey: true, apiKeySource: "stored" }), { text: "已保存", configured: true, tone: "ok" });
  assert.deepEqual(formatApiKeyStatus({ hasApiKey: true, apiKeySource: "env" }), { text: "环境变量", configured: true, tone: "ok" });

  assert.equal(formatModelCapacity(1000000, 64000), "1M · 64K");
  assert.equal(formatModelCapacity(128000, undefined), "128K");

  const provider = {
    id: "bailian",
    displayName: "阿里云百炼",
    hasApiKey: true,
    apiKeySource: "stored",
    active: true,
    activeModelId: "qwen-max",
    models: [
      { id: "qwen-plus", displayName: "Qwen Plus", contextWindow: 128000 },
      { id: "qwen-max", contextWindow: 1000000 }
    ]
  };
  const presets = [
    { id: "bailian/qwen-max", providerKind: "bailian", model: "qwen-max", configured: true, active: true, description: "旗舰" },
    { id: "bailian/qwen-plus", providerKind: "bailian", model: "qwen-plus", configured: true, active: false },
    { id: "bailian/qwen-extra", providerKind: "bailian", model: "qwen-extra", configured: true, active: false },
    { id: "deepseek/deepseek-flash", providerKind: "deepseek", model: "deepseek-flash", configured: true, active: false }
  ];
  const resolved = resolveProviderModels(provider, presets, { providerId: "bailian", modelId: "qwen-max" });
  assert.deepEqual(
    resolved.map((m: { modelId: string }) => m.modelId),
    ["qwen-plus", "qwen-max", "qwen-extra"]
  );
  assert.equal(resolved[0].displayName, "Qwen Plus");
  assert.equal(resolved[0].active, false);
  assert.equal(resolved[1].active, true);
  assert.equal(resolved[1].description, "旗舰");

  // 即使 presets 为空，仍应回退展示 provider.models
  const fallback = resolveProviderModels(provider, [], { providerId: "bailian", modelId: "qwen-max" });
  assert.equal(fallback.length, 2);
  assert.equal(fallback[1].active, true);

  const publicDir = resolve(process.cwd(), "src/web/public");
  const settingsModelsCode = readFileSync(join(publicDir, "settings-models.js"), "utf8");
  const settingsMaintenanceCode = readFileSync(join(publicDir, "settings-maintenance.js"), "utf8");
  assert.doesNotMatch(settingsModelsCode, /\.innerHTML\s*=/);
  assert.doesNotMatch(settingsModelsCode, /<details\b/i);
  assert.doesNotMatch(settingsModelsCode, /m\.provider\s*===/);
  assert.match(settingsModelsCode, /resolveProviderModels/);
  assert.match(settingsModelsCode, /sortModelProviders/);
  assert.match(settingsModelsCode, /function renderModelsOverview[\s\S]*?body\.replaceChildren\(\)/);
  assert.doesNotMatch(settingsModelsCode, /当前默认模型/);
  assert.doesNotMatch(settingsModelsCode, /model-default-select/);
  assert.doesNotMatch(settingsModelsCode, /默认模型/);
  assert.doesNotMatch(settingsModelsCode, /保存连接配置/);
  assert.doesNotMatch(settingsModelsCode, /保存密钥/);
  assert.doesNotMatch(settingsModelsCode, /← /);
  assert.doesNotMatch(settingsMaintenanceCode, /← /);
  assert.doesNotMatch(settingsModelsCode, /"\+ 添加提供商"/);
  assert.doesNotMatch(settingsModelsCode, /chip-check/);
});

test("模型提供商排序（已配置置顶）与输入框未配置态显示", () => {
  const sorted = sortModelProviders([
    { id: "a", hasApiKey: false },
    { id: "b", hasApiKey: true },
    { id: "c", hasApiKey: false },
    { id: "d", hasApiKey: true }
  ]);
  assert.deepEqual(
    sorted.map((p: { id: string }) => p.id),
    ["b", "d", "a", "c"]
  );
  assert.deepEqual(sortModelProviders(null), []);

  assert.deepEqual(resolveComposerModelDisplay(null), {
    configured: false,
    label: "未配置",
    thinkingText: ""
  });
  assert.deepEqual(resolveComposerModelDisplay({ name: "未配置模型" }), {
    configured: false,
    label: "未配置",
    thinkingText: ""
  });
  assert.deepEqual(resolveComposerModelDisplay({ name: "DeepSeek:deepseek-flash", configured: false }), {
    configured: false,
    label: "未配置",
    thinkingText: ""
  });
  assert.deepEqual(
    resolveComposerModelDisplay({
      name: "DeepSeek:deepseek-flash",
      configured: true,
      thinkingLevel: "high",
      supportedThinkingLevels: ["disabled", "low", "medium", "high"]
    }),
    {
      configured: true,
      label: "DeepSeek-V4.1-Flash-1017",
      thinkingText: "高"
    }
  );
  assert.deepEqual(
    resolveComposerModelDisplay({
      name: "openai:gpt-4o-mini",
      configured: true,
      supportedThinkingLevels: []
    }),
    {
      configured: true,
      label: "GPT 4o Mini",
      thinkingText: ""
    }
  );
});

test("正在执行工作流提示与思考行风格一致：无框、左对齐、统一对话列宽", () => {
  const publicDir = resolve(process.cwd(), "src/web/public");
  const chatCss = readFileSync(join(publicDir, "styles/chat.css"), "utf8");
  const transcriptJs = readFileSync(join(publicDir, "transcript.js"), "utf8");

  const barBlock = chatCss.match(/\.turn-live-status-bar\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(barBlock, /border:\s*none;/);
  assert.match(barBlock, /background:\s*transparent;/);
  assert.match(barBlock, /padding:\s*2px 4px 2px 0;/);
  assert.match(barBlock, /max-width:\s*var\(--content-max-width\);/);
  assert.doesNotMatch(barBlock, /max-width:\s*100%/);
  assert.doesNotMatch(barBlock, /border:\s*1px solid/);
  assert.doesNotMatch(barBlock, /background:\s*var\(--bg-code\)/);

  const textBlock = chatCss.match(/\.turn-live-status-text\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(textBlock, /animation:\s*thinking-breathe\b/);
  assert.match(textBlock, /text-overflow:\s*ellipsis;/);

  const liveBarSection = transcriptJs.match(/if\s*\(runningTool\)\s*\{[\s\S]*?\(liveWrap \|\| timeline\)\.append\(bar\);/)?.[0] ?? "";
  assert.ok(liveBarSection.length > 0, "transcript.js 应保留 runningTool 实时状态行挂载于 liveWrap");
  assert.match(liveBarSection, /data-live-bar-call/);
  assert.match(liveBarSection, /turn-live-status-text/);
  assert.doesNotMatch(liveBarSection, /activity-tool-spinner/);

  const timelineChildBlock = chatCss.match(/\.timeline > :not\(\.tui-user-entry\):not\(\.qa-answer-card\)\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(timelineChildBlock, /width:\s*100%;/);
  assert.match(timelineChildBlock, /max-width:\s*var\(--content-max-width\);/);
  assert.match(timelineChildBlock, /margin-left:\s*auto;/);
  assert.match(timelineChildBlock, /margin-right:\s*auto;/);

  const collapseBlock = chatCss.match(/\.turn-process-collapse\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(collapseBlock.length > 0);
  assert.doesNotMatch(collapseBlock, /\bmargin\s*:/);

  const toggleBlock = chatCss.match(/\.turn-process-toggle\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(toggleBlock, /border:\s*none;/);
  assert.match(toggleBlock, /background:\s*transparent;/);
  assert.match(toggleBlock, /padding:\s*2px 4px 2px 0;/);
  assert.doesNotMatch(toggleBlock, /border:\s*1px solid/);
  assert.doesNotMatch(toggleBlock, /border-radius:\s*999px/);

  const toggleHoverBlock = chatCss.match(/\.turn-process-toggle:hover\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(toggleHoverBlock, /background:\s*var\(--bg-hover\)/);

  const detailHoverBlock = chatCss.match(/\.activity-detail-toggle:hover,\s*\.activity-plumbing-toggle:hover\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.doesNotMatch(detailHoverBlock, /background:\s*var\(--bg-hover\)/);

  const collapseToggleJs = transcriptJs.match(/const toggle = el\("button", "turn-process-toggle"\);[\s\S]*?toggle\.addEventListener/)?.[0] ?? "";
  const labelPos = collapseToggleJs.indexOf("turn-process-toggle-label");
  const chevPos = collapseToggleJs.indexOf("toggle.append(chev);");
  assert.ok(labelPos >= 0 && chevPos > labelPos, "turn-process-toggle 应将折叠箭头置于文本右侧");

  const layoutCss = readFileSync(join(publicDir, "styles/layout.css"), "utf8");
  const welcomeBlock = layoutCss.match(/\.welcome-center\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(welcomeBlock, /max-width:\s*var\(--content-max-width\);/);
});

test("任务规划步骤状态图标使用统一 SVG 与四点轮播动画", () => {
  const publicDir = resolve(process.cwd(), "src/web/public");
  const sidebarJs = readFileSync(join(publicDir, "sidebar-review.js"), "utf8");
  const chatCss = readFileSync(join(publicDir, "styles/chat.css"), "utf8");
  const overlaysCss = readFileSync(join(publicDir, "styles/overlays.css"), "utf8");

  assert.doesNotMatch(sidebarJs, /\.innerHTML\s*=/);
  assert.match(sidebarJs, /function createPlanStatusIcon\(status\)/);
  assert.match(sidebarJs, /plan-dot plan-dot-1/);
  assert.match(sidebarJs, /plan-dot plan-dot-4/);
  assert.match(sidebarJs, /M5\.2 8\.2 7\.1 10\.1 10\.8 6\.1/);
  assert.match(sidebarJs, /row\.append\(createPlanStatusIcon\(st\.status\), el\("span", "", st\.title\)\)/);
  assert.match(sidebarJs, /row\.append\(createPlanStatusIcon\(s\.status\), txt\)/);

  assert.match(chatCss, /\.plan-status-icon\s*\{/);
  assert.match(chatCss, /@keyframes plan-dot-chase\b/);
  assert.match(chatCss, /\.ov-step\.done\s*\{/);
  assert.match(chatCss, /\.ov-step\.active\s*\{/);
  assert.match(chatCss, /\.ov-step\.skipped\s*\{/);
  assert.match(chatCss, /\.ov-step\s*\{[^}]*font-size:\s*13\.5px;[^}]*line-height:\s*20px;/);
  assert.match(chatCss, /\.ov-step \.plan-status-icon\s*\{[^}]*transform:\s*translateY\(1px\);/);
  assert.match(chatCss, /\.plan-status-icon\s*\{[^}]*width:\s*15px;[^}]*height:\s*15px;/);
  assert.match(chatCss, /\.plan-status-icon\.status-in_progress\s*\{[^}]*color:\s*var\(--text\);/);

  assert.match(overlaysCss, /\.sb-step\.plan-step\s*\{[^}]*font-size:\s*14px;[^}]*line-height:\s*20px;/);
  assert.match(overlaysCss, /\.sb-step\.plan-step \.plan-status-icon\s*\{[^}]*margin-top:\s*3\.5px;/);
  assert.match(overlaysCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.plan-status-icon \.plan-dot/);
});
