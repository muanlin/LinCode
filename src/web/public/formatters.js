/**
 * LinCode Web UI 纯函数格式化与辅助计算模块（零 DOM 依赖，可直接在 Node 测试）
 */

export const DEFAULT_PLUGIN_CATEGORIES = [
  { id: "tools", label: "Agent 工具", title: "Agent 通用工具", color: "#10b981", order: 20 },
  { id: "core", label: "核心插件", title: "核心插件", color: "#8b5cf6", order: 30 },
  { id: "other", label: "系统扩展", title: "系统与扩展", color: "#38bdf8", order: 40 }
];

const ACCENT_PALETTE = [
  "#f59e0b", "#10b981", "#38bdf8", "#8b5cf6",
  "#ec4899", "#fb923c", "#14b8a6", "#6366f1"
];

export function sanitizeAccentColor(color) {
  if (typeof color !== "string") return null;
  const trimmed = color.trim();
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed) ? trimmed : null;
}

export function pickAccentColor(seed) {
  const s = String(seed ?? "");
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return ACCENT_PALETTE[Math.abs(hash) % ACCENT_PALETTE.length];
}

export function resolvePluginCategoryId(plugin, builtinCatMap = {}) {
  if (typeof plugin?.category === "string" && plugin.category.trim() !== "") {
    return plugin.category.trim();
  }
  const mapped = builtinCatMap[plugin?.id];
  if (mapped) return mapped;
  if (plugin?.protected) return "core";
  if (Array.isArray(plugin?.tools) && plugin.tools.length > 0) return "tools";
  return "other";
}

export function buildPluginCategories(plugins, catalogConfig = null, builtinCatMap = {}) {
  const map = new Map();
  let seq = 0;
  const ensure = (spec, fallbackOrder) => {
    const id = typeof spec.id === "string" ? spec.id.trim() : "";
    if (!id) return null;
    if (!map.has(id)) {
      const label = (typeof spec.label === "string" && spec.label.trim()) || id;
      const title = (typeof spec.title === "string" && spec.title.trim()) || label;
      const color = sanitizeAccentColor(spec.color) || pickAccentColor(id);
      const order = typeof spec.order === "number" && Number.isFinite(spec.order) ? spec.order : fallbackOrder;
      map.set(id, { id, label, title, color, order, seq: seq++, plugins: [] });
    } else {
      const existing = map.get(id);
      if (typeof spec.label === "string" && spec.label.trim()) existing.label = spec.label.trim();
      if (typeof spec.title === "string" && spec.title.trim()) existing.title = spec.title.trim();
      else if (typeof spec.label === "string" && spec.label.trim()) existing.title = spec.label.trim();
      const validColor = sanitizeAccentColor(spec.color);
      if (validColor) existing.color = validColor;
      if (typeof spec.order === "number" && Number.isFinite(spec.order)) existing.order = spec.order;
    }
    return map.get(id);
  };

  for (const def of DEFAULT_PLUGIN_CATEGORIES) ensure(def, def.order);
  if (Array.isArray(catalogConfig?.categories)) {
    for (const custom of catalogConfig.categories) {
      if (custom && typeof custom === "object") ensure(custom, 10);
    }
  }

  for (const p of plugins ?? []) {
    const catId = resolvePluginCategoryId(p, builtinCatMap);
    const catLabel = typeof p?.categoryLabel === "string" && p.categoryLabel.trim() ? p.categoryLabel.trim() : undefined;
    let bucket = map.get(catId);
    if (!bucket) {
      bucket = ensure({ id: catId, label: catLabel || catId, title: catLabel || catId, order: 10 }, 10);
    } else if (catLabel && bucket.label === catId) {
      bucket.label = catLabel;
      if (bucket.title === catId) bucket.title = catLabel;
    }
    bucket.plugins.push(p);
  }

  return Array.from(map.values())
    .filter((b) => b.plugins.length > 0)
    .sort((a, b) => (a.order - b.order) || (a.seq - b.seq));
}

export function groupPluginTools(tools, keyword = "") {
  const groups = new Map();
  const trimmed = String(keyword ?? "").trim().toLowerCase();
  const terms = trimmed ? trimmed.split(/\s+/) : [];
  for (const tool of tools ?? []) {
    if (!tool?.group?.id) continue;
    const { id, label } = tool.group;
    const hay = [id, label, tool.name, tool.summary, tool.description].join(" ").toLowerCase();
    if (terms.length > 0 && !terms.every((term) => hay.includes(term))) continue;
    if (!groups.has(id)) groups.set(id, { label: label || id, tools: [] });
    groups.get(id).tools.push(tool);
  }
  return groups;
}

export function buildToolCatalogSections(tools, keyword = "", stages = null) {
  const groups = groupPluginTools(tools, keyword);
  const sections = [];
  if (Array.isArray(stages) && stages.length > 0) {
    const assigned = new Set();
    for (const stage of stages) {
      if (!stage || typeof stage.id !== "string" || !Array.isArray(stage.groups)) continue;
      const stageTools = [];
      for (const gid of stage.groups) {
        const g = groups.get(gid);
        if (!g) continue;
        assigned.add(gid);
        for (const t of g.tools) stageTools.push({ ...t, groupLabel: g.label });
      }
      if (stageTools.length > 0) {
        sections.push({
          id: stage.id,
          title: stage.title || stage.id,
          color: sanitizeAccentColor(stage.color) || pickAccentColor(stage.id),
          tools: stageTools
        });
      }
    }
    const leftovers = [];
    for (const [gid, g] of groups) {
      if (assigned.has(gid)) continue;
      for (const t of g.tools) leftovers.push({ ...t, groupLabel: g.label });
    }
    if (leftovers.length > 0) {
      sections.push({ id: "other", title: "其他工具", color: "#64748b", tools: leftovers });
    }
    return sections;
  }

  for (const [gid, g] of groups) {
    sections.push({
      id: gid,
      title: g.label,
      color: pickAccentColor(gid),
      tools: g.tools.map((t) => ({ ...t, groupLabel: g.label }))
    });
  }
  return sections;
}

// 各 run 上报的是本轮快照。结束时用结算值替换进度值，不能把两者相加。
export function formatAgentUsage(run) {
  const u = run.usage;
  if (!u) return "用量待返回";
  const hits = u.cachedPromptTokens;
  const cache = Number.isSafeInteger(hits) && hits >= 0 && hits <= u.promptTokens
    ? "命中 " + hits + " · 未命中 " + (u.promptTokens - hits) : "缓存未报告";
  return (run.tokensPartial ? "部分统计 · " : "") + "输入 " + u.promptTokens + " · 输出 " + u.completionTokens + " · " + cache;
}

export function overviewTotals(state) {
  const mainTokens = (state.sessionTotalTokens ?? 0) + (state.isRunning ? state.turnStepTokens ?? 0 : 0);
  const mainTools = (state.entries ?? []).filter(e => e.kind === "tool").length;
  let agentTokens = 0, agentTools = 0, partial = false;
  const seen = new Set();
  for (const run of state.subagents ?? []) {
    if (run.ownerSessionId != null && run.ownerSessionId !== state.sessionId) continue;
    seen.add(run.runId);
    const tokens = run.usage?.totalTokens ?? run.progressTokens;
    agentTokens += tokens ?? 0;
    agentTools += run.toolCallsExecuted ?? 0;
    if (run.tokensPartial || tokens == null || run.status === "running") partial = true;
  }
  // 历史工具回执在会话重新加载后仍可结算，实时列表优先，同一运行仅计一次。
  for (const entry of state.entries ?? []) {
    const receipt = entry.subagentReceipt;
    if (!receipt || !/^sub-[a-f0-9]{8}$/.test(receipt.runId) || seen.has(receipt.runId)) continue;
    if (!Number.isSafeInteger(receipt.toolCallsExecuted) || receipt.toolCallsExecuted < 0) continue;
    seen.add(receipt.runId);
    agentTools += receipt.toolCallsExecuted;
    if (Number.isSafeInteger(receipt.totalTokens) && receipt.totalTokens >= 0) agentTokens += receipt.totalTokens;
    else partial = true;
    if (receipt.tokensPartial) partial = true;
  }
  return { mainTokens, mainTools, agentTokens, agentTools, partial };
}

export const PERMISSION_OPTIONS = [
  { mode: "ask", icon: "⚑", label: "请求批准", shortLabel: "请求批准", description: "编辑文件、执行命令或高风险操作时始终询问" },
  { mode: "auto-safe", icon: "◈", label: "帮我批准", shortLabel: "帮我批准", description: "仅对检测到的风险操作请求批准" },
  { mode: "allow-all", icon: "⚡", label: "完全访问权限", shortLabel: "完全访问", description: "可不受限制地执行命令与读写文件", danger: true },
  { mode: "deny-all", icon: "✕", label: "仅只读访问", shortLabel: "仅只读", description: "拦截所有文件修改与命令执行，仅允许只读操作" }
];

export const COMMAND_ORDER = [
  "/plan", "/build", "/new", "/fork", "/compact", "/perm",
  "/models", "/thinking", "/sessions", "/tasks", "/diff", "/git", "/skills", "/memory", "/plugins",
  "/doctor", "/update", "/help", "/clear", "/trajectory", "/cost", "/init", "/mcp", "/hooks", "/commands", "/agents", "/keys"
];

export const BUILTIN_WEB_COMMANDS = [
  { name: "/plan", description: "进入只读规划模式", usage: "/plan" },
  { name: "/build", description: "进入读写构建模式", usage: "/build" },
  { name: "/models", description: "选择或管理会话模型", usage: "/models" },
  { name: "/thinking", description: "调整当前模型思考强度", usage: "/thinking" },
  { name: "/sessions", description: "浏览、切换、分叉、导出或删除会话", usage: "/sessions" },
  { name: "/new", description: "创建并切换至新空白会话", usage: "/new" },
  { name: "/fork", description: "从当前会话派生分叉会话", usage: "/fork" },
  { name: "/compact", description: "压缩以上对话内容释放上下文空间", usage: "/compact [补充指令]" },
  { name: "/tasks", description: "查看结构化任务规划与进度", usage: "/tasks" },
  { name: "/diff", description: "查看本会话文件变更完整 Diff", usage: "/diff" },
  { name: "/git", description: "查看 Git 仓库状态、提交历史与差异", usage: "/git [status|log|diff]" },
  { name: "/skills", description: "浏览、重载或查看 SKILL.md 技能包", usage: "/skills [list|reload|show <name>]" },
  { name: "/memory", description: "管理跨会话持久化项目记忆", usage: "/memory [list|search <query>|delete <id>]" },
  { name: "/keys", description: "查看键盘快捷键面板", usage: "/keys" },
  { name: "/help", description: "命令导航与环境诊断", usage: "/help" },
  { name: "/clear", description: "清空当前会话视图", usage: "/clear" },
  { name: "/trajectory", description: "查看执行轨迹与审批决策", usage: "/trajectory" },
  { name: "/cost", description: "统计当前会话 Token 与步数开销", usage: "/cost" },
  { name: "/doctor", description: "执行环境、API Key 与工作区配置安全自检", usage: "/doctor" },
  { name: "/update", description: "检查或更新版本", usage: "/update" },
  { name: "/plugins", description: "管理内置工具、能力与扩展插件", usage: "/plugins" },
  { name: "/mcp", description: "查看 MCP 服务、资源与提示词", usage: "/mcp" },
  { name: "/hooks", description: "查看声明式生命周期钩子规则", usage: "/hooks" },
  { name: "/agents", description: "查看运行中子代理与后端", usage: "/agents" },
  { name: "/perm", description: "切换权限策略档位", usage: "/perm" }
];

const KNOWN_MODEL_TOKENS = {
  deepseek: "DeepSeek",
  openai: "OpenAI",
  qwen: "Qwen",
  claude: "Claude",
  gemini: "Gemini",
  gpt: "GPT",
  glm: "GLM"
};

export function formatModelDisplayName(rawName) {
  const trimmed = (rawName || "").trim();
  if (!trimmed) return "LinCode";
  const colonIdx = trimmed.indexOf(":");
  const core = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
  if (!core) return trimmed;
  const lower = core.toLowerCase();
  if (lower === "deepseek-flash") return "DeepSeek-V4.1-Flash-1017";
  if (lower === "deepseek-v4-pro") return "DeepSeek-V4-Pro-0813";
  return core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const pLower = part.toLowerCase();
      if (KNOWN_MODEL_TOKENS[pLower]) return KNOWN_MODEL_TOKENS[pLower];
      if (/^\d/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export function formatThinkingLabel(level) {
  switch (level) {
    case "enabled": return { text: "开启", isDefault: false };
    case "disabled": return { text: "关闭", isDefault: false };
    case "low": return { text: "低", isDefault: false };
    case "medium": return { text: "中", isDefault: false };
    case "high": return { text: "高", isDefault: false };
    case "max": return { text: "超高", isDefault: false };
    default: return { text: "默认", isDefault: true };
  }
}

const EFFORT_STOP_SEQUENCE = ["disabled", "low", "medium", "high", "max"];
const TOGGLE_STOP_SEQUENCE = ["disabled", "enabled"];

export function buildThinkingSliderStops(supportedLevels) {
  const present = new Set();
  if (Array.isArray(supportedLevels)) {
    for (const lv of supportedLevels) {
      if (typeof lv === "string") present.add(lv);
    }
  }
  const hasEffort = present.has("low") || present.has("medium") || present.has("high") || present.has("max");
  const seq = hasEffort ? EFFORT_STOP_SEQUENCE : TOGGLE_STOP_SEQUENCE;
  const stops = seq.filter((lv) => present.has(lv));
  return stops.length > 0 ? stops : ["disabled", "low", "medium", "high", "max"];
}

export function getDefaultThinkingLevel(supportedLevels) {
  if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) return undefined;
  const stops = buildThinkingSliderStops(supportedLevels);
  if (stops.includes("medium")) return "medium";
  if (stops.includes("enabled")) return "enabled";
  return stops[Math.floor((stops.length - 1) / 2)];
}

export function resolveEffectiveThinkingLevel(level, supportedLevels) {
  if (!Array.isArray(supportedLevels) || supportedLevels.length === 0) return null;
  const stops = buildThinkingSliderStops(supportedLevels);
  if (typeof level === "string" && stops.includes(level)) return level;
  return getDefaultThinkingLevel(supportedLevels) ?? null;
}

export function formatArgsPreview(raw) {
  if (!raw) return "";
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const pairs = Object.entries(obj).slice(0, 2).map(([k, v]) => {
        const str = typeof v === "string" ? v : JSON.stringify(v);
        const clipped = str.length > 36 ? `${str.slice(0, 33)}...` : str;
        return `${k}: ${clipped}`;
      });
      return pairs.join(", ");
    }
  } catch {
    /* 忽略半截 JSON */
  }
  const clean = String(raw).replace(/\s+/g, " ").trim();
  return clean.length > 48 ? `${clean.slice(0, 45)}...` : clean;
}

export function parseJsonObject(raw) {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* 忽略非 JSON */
  }
  return undefined;
}

export function resolveToolDisplay(entry) {
  const args = parseJsonObject(entry.rawArguments);
  if (entry.name === "write_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : undefined;
    const lineCount = content ? content.replace(/\r\n/g, "\n").split("\n").length : 0;
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText: content && content.length > 0 ? content : entry.fullOutput,
      collapsedSuffix: lineCount > 0 ? ` · ${lineCount} 行` : "",
      colorizeDiff: false,
      showLineNumbers: true
    };
  }
  if (entry.name === "edit_file" && args) {
    const filePath = typeof args.path === "string" ? args.path : "";
    let expandableText = entry.fullOutput;
    if ((!expandableText || !expandableText.includes("\n")) && typeof args.target === "string") {
      const targetLines = args.target.replace(/\r\n/g, "\n").split("\n").map((l) => `- ${l}`);
      const replLines = typeof args.replacement === "string"
        ? args.replacement.replace(/\r\n/g, "\n").split("\n").map((l) => `+ ${l}`)
        : [];
      expandableText = [...targetLines, ...replLines].join("\n");
    }
    return {
      headerArgs: filePath || entry.argsPreview,
      expandableText,
      collapsedSuffix: "",
      colorizeDiff: true,
      showLineNumbers: false
    };
  }
  if (entry.name === "question" && args) {
    const qList = Array.isArray(args.questions) ? args.questions : undefined;
    let summary = "";
    if (qList && qList.length > 0) {
      const firstQ = qList[0] && typeof qList[0].question === "string" ? qList[0].question.trim() : "";
      summary = qList.length === 1 && firstQ ? firstQ : `${qList.length} 个问题`;
    } else if (typeof args.question === "string") {
      summary = args.question.trim();
    }
    return {
      headerArgs: summary || entry.argsPreview,
      expandableText: entry.fullOutput,
      collapsedSuffix: "",
      colorizeDiff: false,
      showLineNumbers: false
    };
  }
  return {
    headerArgs: entry.argsPreview,
    expandableText: entry.fullOutput,
    collapsedSuffix: "",
    colorizeDiff: false,
    showLineNumbers: false
  };
}

export function isToolExpandable(entry) {
  if (entry.status === "running") return false;
  const resolved = resolveToolDisplay(entry);
  const text = resolved.expandableText;
  if (!text) return false;
  if (entry.name === "write_file" || entry.name === "edit_file") return text.length > 0;
  return text.includes("\n") || text.length > 72;
}

export function isToolGroupCollapsed(group, collapsedToolGroups, expandedToolGroups) {
  const groupId = group[0]?.callId;
  if (!groupId || group.length < 2) return false;
  if (expandedToolGroups.has(groupId)) return false;
  if (collapsedToolGroups.has(groupId)) return true;
  return group.length >= 3;
}

export function filterModalItems(items, rawQuery) {
  if (!Array.isArray(items)) return [];
  const tokens = (rawQuery || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return items;
  return items.filter((it) => {
    if (it.isHeader) return false;
    const haystack = `${it.id ?? ""}\n${it.label ?? ""}\n${it.description ?? ""}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function mergeSlashCommandLists(serverCommands, rawQuery = "") {
  const byName = new Map();
  for (const c of BUILTIN_WEB_COMMANDS) byName.set(c.name, c);
  for (const c of serverCommands ?? []) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    byName.set(name, { name, description: c.description, usage: c.usage || name });
  }
  const rank = new Map(COMMAND_ORDER.map((n, idx) => [n, idx]));
  const q = (rawQuery || "").trim().toLowerCase();
  const list = [...byName.values()].filter((c) => {
    if (!q || q === "/") return true;
    const bare = q.startsWith("/") ? q.slice(1) : q;
    return c.name.toLowerCase().includes(q) || (c.description || "").toLowerCase().includes(bare);
  });
  list.sort((a, b) => (rank.get(a.name) ?? 100) - (rank.get(b.name) ?? 100) || a.name.localeCompare(b.name));
  return list;
}

export function formatRelativeTime(isoString, nowMs = Date.now()) {
  if (!isoString) return "";
  const ms = Date.parse(String(isoString));
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.floor(diffDay / 30);
  if (diffMo < 12) return `${diffMo}mo`;
  return `${Math.floor(diffDay / 365)}y`;
}

export function formatExactTimestamp(isoString) {
  if (!isoString) return "";
  const ms = Date.parse(String(isoString));
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function sortSessionsByTime(sessions) {
  if (!Array.isArray(sessions)) return [];
  return [...sessions].sort((a, b) => {
    const ta = Date.parse(String(a?.updatedAt || ""));
    const tb = Date.parse(String(b?.updatedAt || ""));
    if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) {
      return tb - ta;
    }
    const timeCmp = String(b?.updatedAt || "").localeCompare(String(a?.updatedAt || ""));
    if (timeCmp !== 0) return timeCmp;
    return String(b?.sessionId || "").localeCompare(String(a?.sessionId || ""));
  });
}

export function classifyToolAction(toolName) {
  const name = String(toolName ?? "").trim();
  if (!name) return "other";
  if (
    name === "edit_file" ||
    name === "write_file" ||
    name === "delete_file" ||
    name === "patch_file" ||
    name === "apply_patch" ||
    name === "git_commit" ||
    name === "git_stash" ||
    name === "git_worktree" ||
    name === "memory_save" ||
    name === "memory_delete" ||
    name === "github_create_issue" ||
    name === "github_add_comment" ||
    /^(edit|write|create|patch|delete|remove|save|modify)_/i.test(name) ||
    /(edit|write|patch|delete)_file/i.test(name)
  ) {
    return "edit";
  }
  if (
    name === "shell" ||
    name === "run_command" ||
    name === "bash" ||
    name === "exec" ||
    name === "terminal" ||
    /(shell|command|exec|terminal)/i.test(name)
  ) {
    return "command";
  }
  if (
    name === "subagent" ||
    name === "dispatch_subagent" ||
    name === "delegate" ||
    /(subagent|delegate|^agent_)/i.test(name)
  ) {
    return "agent";
  }
  if (name === "update_plan" || name === "task_plan") {
    return "plan";
  }
  if (
    name === "read_file" ||
    name === "list_dir" ||
    name === "list_files" ||
    name === "glob" ||
    name === "grep" ||
    name === "search_files" ||
    name === "search_code" ||
    name === "code_search" ||
    name === "web_search" ||
    name === "web_find_in_page" ||
    name === "fetch_url" ||
    name === "git_status" ||
    name === "git_diff" ||
    name === "git_log" ||
    name === "git_blame" ||
    name === "git_branch" ||
    name === "skill_list" ||
    name === "skill_load" ||
    name === "memory_search" ||
    name === "memory_list" ||
    name === "github_search_repos" ||
    name === "github_search_code" ||
    name === "github_get_issue" ||
    name === "github_get_pr" ||
    name === "github_read_file" ||
    /(^read_|^list_|^glob|^grep|^search_|^find_|^fetch_|^view_|^lsp_|_search$)/i.test(name)
  ) {
    return "search";
  }
  return "other";
}

function getBaseName(filePath) {
  const str = String(filePath ?? "").trim();
  if (!str) return "";
  const parts = str.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || str;
}

export function formatToolActionLabel(toolName, rawArguments) {
  const name = String(toolName ?? "").trim();
  const category = classifyToolAction(name);
  const args = parseJsonObject(rawArguments);
  const preview = formatArgsPreview(rawArguments);
  if (name === "edit_file") {
    return { category, verb: "编辑", target: (args && typeof args.path === "string" ? args.path : "") || preview };
  }
  if (name === "write_file") {
    return { category, verb: "写入", target: (args && typeof args.path === "string" ? args.path : "") || preview };
  }
  if (name === "delete_file") {
    return { category, verb: "删除", target: (args && typeof args.path === "string" ? args.path : "") || preview };
  }
  if (name === "read_file") {
    return { category, verb: "读取", target: (args && typeof args.path === "string" ? args.path : "") || preview };
  }
  if (category === "command") {
    const cmd = args && typeof args.command === "string"
      ? args.command
      : args && typeof args.cmd === "string"
        ? args.cmd
        : preview;
    return { category, verb: "运行", target: cmd };
  }
  if (name === "grep" || name === "glob" || /^search_/i.test(name) || name === "code_search" || name === "web_search" || name === "web_find_in_page" || name === "memory_search" || name === "github_search_repos" || name === "github_search_code") {
    const target = (args && (args.pattern || args.query || args.path)) ? String(args.pattern || args.query || args.path) : preview;
    return { category, verb: "检索", target };
  }
  if (name.startsWith("git_")) {
    return { category, verb: name.replace(/^git_/, "Git "), target: (args && (args.path || args.message || args.branch || args.action)) ? String(args.path || args.message || args.branch || args.action) : preview };
  }
  if (name.startsWith("skill_")) {
    return { category, verb: name === "skill_load" ? "加载技能" : "技能列表", target: (args && (args.name || args.query)) ? String(args.name || args.query) : preview };
  }
  if (category === "agent") {
    const target = (args && (args.role || args.task)) ? String(args.role || args.task) : preview;
    return { category, verb: "子代理", target };
  }
  return { category, verb: name || "tool", target: preview };
}

export function summarizeToolGroup(tools) {
  const list = Array.isArray(tools) ? tools.filter(Boolean) : [];
  let editFiles = new Set();
  let editNoPathCount = 0;
  let readFiles = new Set();
  let readNoPathCount = 0;
  let allSearchAreRead = true;
  let commandCount = 0;
  let searchCount = 0;
  let agentCount = 0;
  let planCount = 0;
  let otherCount = 0;
  let errorCount = 0;
  let totalMs = 0;
  let runningTool = null;
  let completedCount = 0;

  for (const t of list) {
    if (t.status === "error") errorCount++;
    if (typeof t.elapsedMs === "number" && t.elapsedMs > 0) totalMs += t.elapsedMs;
    if (t.status === "running") runningTool = t;
    else completedCount++;

    const cat = classifyToolAction(t.name);
    const args = parseJsonObject(t.rawArguments);
    const p = args && typeof args.path === "string" ? args.path.trim() : "";
    if (cat === "edit") {
      if (p) editFiles.add(p);
      else editNoPathCount++;
    } else if (cat === "command") {
      commandCount++;
    } else if (cat === "agent") {
      agentCount++;
    } else if (cat === "plan") {
      planCount++;
    } else if (cat === "search") {
      searchCount++;
      if (t.name === "read_file") {
        if (p) readFiles.add(p);
        else readNoPathCount++;
      } else {
        allSearchAreRead = false;
      }
    } else {
      otherCount++;
    }
  }

  const editTotal = editFiles.size + editNoPathCount;
  const icon = editTotal > 0
    ? "edit"
    : commandCount > 0
      ? "terminal"
      : agentCount > 0
        ? "agent"
        : searchCount > 0
          ? "search"
          : "tool";

  let label = "";
  if (list.length === 1 && !runningTool) {
    const only = list[0];
    const cat = classifyToolAction(only.name);
    const args = parseJsonObject(only.rawArguments);
    const base = getBaseName(args && typeof args.path === "string" ? args.path : "");
    if (cat === "edit") {
      label = base ? `已编辑 ${base}` : "已编辑 1 个文件";
    } else if (cat === "command") {
      label = "已运行 1 条命令";
    } else if (cat === "agent") {
      label = "已调用子代理";
    } else if (cat === "plan") {
      label = "已更新任务规划";
    } else if (cat === "search") {
      label = only.name === "read_file" && base ? `已读取 ${base}` : "已查阅 1 项";
    } else {
      label = `已执行 ${only.name || "工具"}`;
    }
  } else {
    const parts = [];
    if (editTotal > 0) parts.push(`已编辑 ${editTotal} 个文件`);
    if (commandCount > 0) parts.push(`已运行 ${commandCount} 条命令`);
    if (searchCount > 0) {
      if (allSearchAreRead && (readFiles.size + readNoPathCount) > 0) {
        parts.push(`已读取 ${readFiles.size + readNoPathCount} 个文件`);
      } else {
        parts.push(`已查阅 ${searchCount} 项`);
      }
    }
    if (agentCount > 0) parts.push(`已委派 ${agentCount} 个子代理`);
    if (otherCount > 0) parts.push(`已执行 ${otherCount} 项操作`);
    if (parts.length === 0 && planCount > 0) parts.push("已更新任务规划");
    label = parts.length > 0 ? parts.join("，") : `已执行 ${list.length} 项操作`;
  }

  let runningLabel = "";
  if (runningTool) {
    const cat = classifyToolAction(runningTool.name);
    const args = parseJsonObject(runningTool.rawArguments);
    const base = getBaseName(args && typeof args.path === "string" ? args.path : "");
    if (cat === "command") runningLabel = "正在运行命令…";
    else if (cat === "edit") runningLabel = base ? `正在编辑 ${base}…` : "正在编辑文件…";
    else if (cat === "search") runningLabel = runningTool.name === "read_file" && base ? `正在读取 ${base}…` : "正在查阅代码…";
    else if (cat === "agent") runningLabel = "子代理执行中…";
    else if (cat === "plan") runningLabel = "正在更新任务规划…";
    else runningLabel = `正在执行 ${runningTool.name || "工具"}…`;
    if (completedCount > 0) {
      runningLabel += `（已完成 ${completedCount} 项）`;
    }
  }

  return { icon, label, runningLabel, errorCount, totalMs };
}

export function computeContextUsagePercent(stateLike) {
  const usedTokens = stateLike && stateLike.contextTokens > 0
    ? stateLike.contextTokens
    : (stateLike && stateLike.lastTokens > 0 ? stateLike.lastTokens : 0);
  const maxTokens = stateLike && stateLike.maxContextTokens > 0 ? stateLike.maxContextTokens : 128000;
  const remainingTokens = Math.max(0, maxTokens - usedTokens);
  const percent = usedTokens > 0 ? Math.min(100, Math.max(1, Math.round((usedTokens / maxTokens) * 100))) : 0;
  const level = percent >= 88 ? "danger" : percent >= 70 ? "warn" : "normal";
  return { percent, usedTokens, maxTokens, remainingTokens, level };
}

const BUILTIN_PLUMBING_SET = new Set([
  "discover_tools",
  "read_tool_output",
  "update_plan"
]);

export function resolveToolVisibility(entry, toolMetaMap = {}) {
  const direct = entry?.visibility;
  if (direct === "primary" || direct === "secondary" || direct === "plumbing") {
    return direct;
  }
  const name = String(entry?.name ?? "").trim();
  const metaVis = toolMetaMap && name ? toolMetaMap[name]?.visibility : undefined;
  if (metaVis === "primary" || metaVis === "secondary" || metaVis === "plumbing") {
    return metaVis;
  }
  if (
    BUILTIN_PLUMBING_SET.has(name) ||
    /_tool_search$|_decision_log$|_workflow_stage$/i.test(name)
  ) {
    return "plumbing";
  }
  if (classifyToolAction(name) === "search") {
    return "secondary";
  }
  return "primary";
}

export function extractLegacyDispatchInfo(entry) {
  const dispatch = parseJsonObject(entry?.rawArguments);
  if (
    !dispatch ||
    !dispatch.runId ||
    !Number.isInteger(dispatch.revision) ||
    typeof dispatch.action !== "string" ||
    typeof dispatch.direction !== "string"
  ) {
    return null;
  }
  return {
    title: `工作流 · ${dispatch.action}`,
    subtitle: `Rev ${dispatch.revision}`,
    detailBlock: {
      label: `主模型决策 · ${dispatch.action}`,
      content: dispatch.direction,
      defaultCollapsed: true
    }
  };
}

export function extractToolErrorSummary(entry, maxChars = 140) {
  if (!entry || entry.status === "ok" || entry.status === "running") {
    return "";
  }
  const direct = entry.errorSummary || entry.display?.summary || entry.outcome?.message;
  if (typeof direct === "string" && direct.trim() !== "") {
    const clean = direct.replace(/\s+/g, " ").trim();
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
  }
  const raw = typeof entry.fullOutput === "string" ? entry.fullOutput : "";
  if (!raw) return "";
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
  }
  return "";
}

export function formatToolItemDisplay(entry, toolMetaMap = {}) {
  const name = String(entry?.name ?? "").trim();
  const meta = toolMetaMap && name ? toolMetaMap[name] : undefined;
  const visibility = resolveToolVisibility(entry, toolMetaMap);
  const category = entry?.category || meta?.category || classifyToolAction(name);
  const fallback = formatToolActionLabel(name, entry?.rawArguments);
  const legacy = !entry?.display ? extractLegacyDispatchInfo(entry) : null;

  let title = fallback.verb;
  let subtitle = fallback.target || "";
  let summary = "";
  let detailBlocks = [];

  if (entry?.display && typeof entry.display.title === "string" && entry.display.title.trim()) {
    title = entry.display.title.trim();
    subtitle = typeof entry.display.subtitle === "string" ? entry.display.subtitle : "";
    summary = typeof entry.display.summary === "string" ? entry.display.summary : "";
    if (Array.isArray(entry.display.detailBlocks)) {
      detailBlocks = entry.display.detailBlocks.filter(
        (b) => b && typeof b.label === "string" && typeof b.content === "string" && b.content.trim() !== ""
      );
    }
  } else if (legacy) {
    title = legacy.title;
    subtitle = legacy.subtitle;
    detailBlocks = [legacy.detailBlock];
  } else if (meta?.label) {
    title = meta.label;
    const args = parseJsonObject(entry?.rawArguments);
    if (args && Array.isArray(meta.targetKeys)) {
      const parts = [];
      for (const k of meta.targetKeys) {
        const v = args[k];
        if (typeof v === "string" && v.trim() && v.length <= 96) {
          parts.push(v.trim());
        } else if (typeof v === "number" || typeof v === "boolean") {
          parts.push(String(v));
        }
        if (parts.length >= 2) break;
      }
      subtitle = parts.join(" · ");
    }
  }

  if (!summary && entry?.status === "error") {
    summary = extractToolErrorSummary(entry);
  }

  return { title, subtitle, category, visibility, summary, detailBlocks };
}

function formatCompactDurationZh(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}分${rem}秒` : `${min}分钟`;
}

export function groupEntriesIntoTurns(entries, isRunning = false, toolMetaMap = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const rawTurns = [];
  let current = null;

  const startTurn = (userEntry, idx) => {
    current = {
      turnKey: `turn-${idx}`,
      userEntry: userEntry || null,
      items: [],
      turnSummary: null
    };
    rawTurns.push(current);
  };

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (!entry) continue;
    if (entry.kind === "user") {
      startTurn(entry, i);
      continue;
    }
    if (!current) {
      startTurn(null, i);
    }
    if (entry.kind === "turn_summary") {
      current.turnSummary = entry;
      continue;
    }
    current.items.push(entry);
  }

  return rawTurns.map((turn, turnIdx) => {
    const isLastTurn = turnIdx === rawTurns.length - 1;
    const isLive = Boolean(isRunning && isLastTurn && !turn.turnSummary);
    const items = turn.items;

    // 找出本轮中最后一个工具或 assistant 的位置，用于推断无 phase 旧历史的归属
    let lastToolIdx = -1;
    let lastAssistantIdx = -1;
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind === "tool" && items[i].name !== "question") lastToolIdx = i;
      if (items[i].kind === "assistant") lastAssistantIdx = i;
    }

    const processEntries = [];
    const finalEntries = [];
    const artifacts = [];
    let toolCount = 0;
    let primaryCount = 0;
    let plumbingCount = 0;
    let errorCount = 0;
    let commentaryCount = 0;
    let elapsedMs = 0;

    for (let i = 0; i < items.length; i++) {
      const entry = items[i];
      if (entry.kind === "artifact") {
        artifacts.push(entry);
        continue;
      }
      if (entry.kind === "tool") {
        if (entry.name !== "question") {
          toolCount += 1;
          const vis = resolveToolVisibility(entry, toolMetaMap);
          if (vis === "plumbing") plumbingCount += 1;
          else if (vis === "primary") primaryCount += 1;
          if (entry.status === "error") errorCount += 1;
          if (typeof entry.elapsedMs === "number" && entry.elapsedMs > 0) elapsedMs += entry.elapsedMs;
        }
        processEntries.push(entry);
        continue;
      }
      if (entry.kind === "assistant") {
        if (entry.phase === "final_answer") {
          finalEntries.push(entry);
        } else if (entry.phase === "commentary") {
          commentaryCount += 1;
          processEntries.push(entry);
        } else if (i === lastAssistantIdx && i > lastToolIdx && !isLive) {
          finalEntries.push(entry);
        } else if (i === lastAssistantIdx && i > lastToolIdx && isLive) {
          finalEntries.push(entry);
        } else {
          commentaryCount += 1;
          processEntries.push(entry);
        }
        continue;
      }
      processEntries.push(entry);
    }

    if (turn.turnSummary) {
      const sumMs = typeof turn.turnSummary.elapsedMs === "number"
        ? turn.turnSummary.elapsedMs
        : Math.round((Number.parseFloat(String(turn.turnSummary.elapsedSec ?? "0")) || 0) * 1000);
      if (sumMs > 0) elapsedMs = sumMs;
    }

    const hasFinalAnswer = finalEntries.some((e) => typeof e.text === "string" && e.text.trim() !== "");
    return {
      turnKey: turn.turnKey,
      userEntry: turn.userEntry,
      processEntries,
      finalEntries,
      artifacts,
      turnSummary: turn.turnSummary,
      isLive,
      hasFinalAnswer,
      stats: { toolCount, primaryCount, plumbingCount, errorCount, commentaryCount, elapsedMs }
    };
  });
}

export function summarizeTurnProcess(turn) {
  const stats = turn?.stats ?? {};
  const parts = ["已完成工作过程"];
  if (stats.elapsedMs > 0) {
    parts.push(`用时 ${formatCompactDurationZh(stats.elapsedMs)}`);
  }
  if (stats.toolCount > 0) {
    parts.push(`${stats.toolCount} 项操作`);
  } else if (stats.commentaryCount > 0) {
    parts.push(`${stats.commentaryCount} 条进度`);
  }
  if (stats.errorCount > 0) {
    parts.push(`${stats.errorCount} 项异常`);
  }
  return parts.join(" · ");
}

export function deriveHistoricalSubagents(entries, liveRuns, sessionId) {
  const byId = new Map();
  const list = Array.isArray(liveRuns) ? liveRuns : [];
  for (const run of list) {
    if (!run || !run.runId) continue;
    if (sessionId && run.ownerSessionId != null && run.ownerSessionId !== sessionId) continue;
    byId.set(run.runId, run);
  }
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.kind !== "tool") continue;
    if (Array.isArray(entry.subagentUsage)) {
      for (const u of entry.subagentUsage) {
        if (!u || !u.runId || byId.has(u.runId)) continue;
        byId.set(u.runId, {
          ...u,
          ownerSessionId: sessionId ?? undefined,
          historical: true
        });
      }
    }
    const receipt = entry.subagentReceipt;
    if (receipt && typeof receipt.runId === "string" && /^sub-[a-f0-9]{8}$/.test(receipt.runId) && !byId.has(receipt.runId)) {
      byId.set(receipt.runId, {
        runId: receipt.runId,
        role: receipt.role || "subagent",
        backend: receipt.backend || "builtin",
        status: receipt.status || "completed",
        steps: receipt.steps ?? 0,
        toolCallsExecuted: receipt.toolCallsExecuted ?? 0,
        usage: Number.isSafeInteger(receipt.totalTokens) ? { totalTokens: receipt.totalTokens, promptTokens: 0, completionTokens: 0 } : undefined,
        tokensPartial: Boolean(receipt.tokensPartial),
        ownerSessionId: sessionId ?? undefined,
        historical: true
      });
    }
  }
  return Array.from(byId.values());
}

export function annotateToolRetries(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const counts = new Map();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const tool = list[i];
    const name = String(tool?.name ?? "").trim();
    const prev = i > 0 ? list[i - 1] : null;
    const prevName = String(prev?.name ?? "").trim();
    const prevState = counts.get(name) ?? { attempts: 0, hadError: false };
    const nextAttempts = prevState.attempts + 1;
    const isRetry = nextAttempts > 1 && (prevState.hadError || (prevName === name && prev?.status === "error"));
    counts.set(name, {
      attempts: nextAttempts,
      hadError: prevState.hadError || tool?.status === "error"
    });
    out.push({ tool, attempt: nextAttempts, isRetry });
  }
  return out;
}

export function computeUpdateProgressPercent(job) {
  if (!job || typeof job !== "object") return 0;
  if (job.status === "idle") return 0;
  if (job.status === "done" || job.restarting) return 100;
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const activeStep = steps.find((s) => s && s.status === "in_progress");
  const errorStep = steps.find((s) => s && s.status === "error");
  const focusStep = activeStep || (job.status === "error" ? errorStep : null);
  if (focusStep?.id === "check") return 10;
  if (focusStep?.id === "download") {
    if (typeof job.percent === "number" && Number.isFinite(job.percent)) {
      return Math.min(70, 15 + Math.round(Math.max(0, Math.min(100, job.percent)) * 0.55));
    }
    return 20;
  }
  if (focusStep?.id === "verify") return 78;
  if (focusStep?.id === "install") return 90;
  if (focusStep?.id === "restart") return 96;
  if (typeof job.percent === "number" && Number.isFinite(job.percent) && (job.status === "running" || job.status === "error")) {
    return Math.max(0, Math.min(100, Math.round(job.percent)));
  }
  if (steps.length === 0) return 0;
  const doneCount = steps.filter((s) => s && s.status === "done").length;
  const activeHalf = activeStep ? 0.5 : 0;
  return Math.min(100, Math.round(((doneCount + activeHalf) / steps.length) * 100));
}

export function resolveUpdateProgressView(job) {
  const rawSteps = Array.isArray(job?.steps) ? job.steps : [];
  const steps = rawSteps
    .filter((s) => s && typeof s === "object")
    .map((s) => ({
      id: String(s.id ?? ""),
      label: String(s.label ?? s.id ?? ""),
      status: s.status === "done" || s.status === "in_progress" || s.status === "error" ? s.status : "pending",
      detail: typeof s.detail === "string" ? s.detail : ""
    }));
  const percent = job?.restarting ? 100 : computeUpdateProgressPercent(job);
  const activeIdx = steps.findIndex((s) => s.status === "in_progress");
  const errorIdx = steps.findIndex((s) => s.status === "error");
  const doneCount = steps.filter((s) => s.status === "done").length;
  let stepCounter = "";
  if (steps.length > 0) {
    if (job?.status === "done" || job?.restarting) {
      stepCounter = `已完成 ${steps.length}/${steps.length}`;
    } else if (activeIdx !== -1) {
      stepCounter = `步骤 ${activeIdx + 1}/${steps.length}`;
    } else if (errorIdx !== -1) {
      stepCounter = `步骤 ${errorIdx + 1}/${steps.length}`;
    } else {
      stepCounter = `步骤 ${Math.min(steps.length, doneCount + 1)}/${steps.length}`;
    }
  }
  const activeStep = activeIdx !== -1 ? steps[activeIdx] : null;
  const headline = job?.restarting
    ? (job.restartMessage || "更新已完成，正在重启并等待自动重连…")
    : job?.status === "error"
      ? (job.error || job.phase || "更新失败")
      : job?.status === "running"
        ? (job.phase || activeStep?.label || "正在更新…")
        : (job?.phase || "更新已完成");
  return { percent, headline, stepCounter, steps };
}

export function formatTokenCapacity(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  if (value >= 1000000) return `${Math.round(value / 1000000)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(Math.floor(value));
}

export function formatModelCapacity(contextWindow, maxOutputTokens) {
  return [formatTokenCapacity(contextWindow), formatTokenCapacity(maxOutputTokens)]
    .filter(Boolean)
    .join(" · ");
}

export function formatProtocolLabel(api) {
  switch (api) {
    case "openai-completions":
      return "OpenAI 兼容";
    case "anthropic-messages":
      return "Anthropic Messages";
    case "google-generative-ai":
      return "Gemini API";
    default:
      return String(api || "");
  }
}

export function formatApiKeyStatus(provider) {
  if (!provider?.hasApiKey) {
    return { text: "未配置", configured: false, tone: "" };
  }
  if (provider.apiKeySource === "stored") {
    return { text: "已保存", configured: true, tone: "ok" };
  }
  if (provider.apiKeySource === "env") {
    return { text: "环境变量", configured: true, tone: "ok" };
  }
  return { text: "已配置", configured: true, tone: "ok" };
}

export function resolveProviderModels(provider, allPresets = [], activeSelection = null) {
  if (!provider || typeof provider.id !== "string") return [];
  const pid = provider.id;
  const presetByModelId = new Map();
  for (const m of Array.isArray(allPresets) ? allPresets : []) {
    if (!m) continue;
    const owner = m.providerKind || m.providerId || m.provider;
    if (owner === pid && typeof m.model === "string" && !presetByModelId.has(m.model)) {
      presetByModelId.set(m.model, m);
    }
  }

  const out = [];
  const seen = new Set();
  const rawModels = Array.isArray(provider.models) ? provider.models : [];

  const isModelActive = (modelId, preset) => {
    if (preset?.active) return true;
    if (activeSelection && activeSelection.providerId === pid && activeSelection.modelId === modelId) return true;
    return Boolean(provider.active && provider.activeModelId === modelId);
  };

  for (const rawModel of rawModels) {
    if (!rawModel || typeof rawModel.id !== "string") continue;
    const modelId = rawModel.id;
    seen.add(modelId);
    const preset = presetByModelId.get(modelId) ?? null;
    const displayName =
      (typeof rawModel.displayName === "string" && rawModel.displayName.trim()) ||
      formatModelDisplayName(modelId);
    out.push({
      presetId: preset?.id || `${pid}/${modelId}`,
      providerId: pid,
      modelId,
      displayName,
      description: rawModel.description || preset?.description || "",
      contextWindow: rawModel.contextWindow ?? preset?.contextWindow,
      maxOutputTokens: rawModel.maxOutputTokens ?? preset?.maxOutputTokens,
      thinkingLevels: rawModel.thinkingLevels ?? preset?.thinkingLevels ?? [],
      configured: Boolean(provider.hasApiKey || preset?.configured),
      active: isModelActive(modelId, preset),
      presetEntry: preset,
      rawModel
    });
  }

  for (const [modelId, preset] of presetByModelId) {
    if (seen.has(modelId)) continue;
    out.push({
      presetId: preset.id || `${pid}/${modelId}`,
      providerId: pid,
      modelId,
      displayName: formatModelDisplayName(modelId),
      description: preset.description || "",
      contextWindow: preset.contextWindow,
      maxOutputTokens: preset.maxOutputTokens,
      thinkingLevels: preset.thinkingLevels ?? [],
      configured: Boolean(provider.hasApiKey || preset.configured),
      active: isModelActive(modelId, preset),
      presetEntry: preset,
      rawModel: null
    });
  }

  return out;
}

export function sortModelProviders(providers) {
  if (!Array.isArray(providers)) return [];
  const configured = [];
  const unconfigured = [];
  for (const p of providers) {
    if (p?.hasApiKey) configured.push(p);
    else unconfigured.push(p);
  }
  return [...configured, ...unconfigured];
}

export function resolveComposerModelDisplay(currentModel) {
  const rawName = typeof currentModel?.name === "string" ? currentModel.name.trim() : "";
  const configured = Boolean(rawName) && rawName !== "未配置模型" && currentModel?.configured !== false;
  if (!configured) {
    return { configured: false, label: "未配置", thinkingText: "" };
  }
  const supported = Array.isArray(currentModel?.supportedThinkingLevels)
    ? currentModel.supportedThinkingLevels
    : [];
  const effective = supported.length > 0
    ? resolveEffectiveThinkingLevel(currentModel?.thinkingLevel, supported)
    : null;
  return {
    configured: true,
    label: formatModelDisplayName(rawName),
    thinkingText: effective ? formatThinkingLabel(effective).text : ""
  };
}
