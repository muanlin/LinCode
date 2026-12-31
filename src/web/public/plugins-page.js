/**
 * LinCode Web UI - 全页式插件中心与工具目录 (plugins-page.js)
 */

import {
  buildPluginCategories,
  buildToolCatalogSections,
  sanitizeAccentColor
} from "./formatters.js";
import { $, el, makeSvgPaths, showToast } from "./markdown.js";
import { closeModal, openModal, renderModal } from "./modal-engine.js";
import { api, hasActiveDock, post, state } from "./state.js";

const hooks = {
  onRefreshPlugins: async () => {},
  onRefreshState: async () => {},
  onSyncViewMode: () => {},
  onClosePopups: () => {},
  onRenderSessionDrawer: () => {}
};

export function configurePluginsPage(config = {}) {
  for (const key of Object.keys(hooks)) {
    if (typeof config[key] === "function") hooks[key] = config[key];
  }
}

export function isPluginsViewOpen() {
  return pluginsViewOpen;
}

export function setPluginsViewOpen(open) {
  pluginsViewOpen = Boolean(open);
}

export function getPluginsActiveTab() {
  return pluginsActiveTab;
}

export function setPluginsActiveTab(tab) {
  pluginsActiveTab = String(tab || "all");
}

let pluginsViewOpen = false;

let pluginsActiveTab = "all";

let expandedPluginId = null;

export function updatePluginsBackButton() {
  const btn = $("plugins-back-btn");
  if (!btn) return;
  btn.replaceChildren();
  btn.classList.toggle("is-running", Boolean(state.isRunning));
  const label = state.isRunning
    ? "返回运行中会话"
    : state.entries.length > 0 || hasActiveDock()
      ? "返回当前会话"
      : "返回工作台";
  if (state.isRunning) {
    btn.append(el("span", "plugins-back-dot"));
  }
  btn.append(makeSvgPaths(["M19 12H5", "m12 19-7-7 7-7"], 14));
  btn.append(el("span", "plugins-back-label", label));
  const titleText = (state.sessionTitle || "").trim();
  if (titleText && (state.isRunning || state.entries.length > 0 || hasActiveDock())) {
    btn.append(el("span", "plugins-back-session truncate", titleText));
  }
}

export function closePluginsPage() {
  if (!pluginsViewOpen) return;
  pluginsViewOpen = false;
  hooks.onSyncViewMode();
  hooks.onRenderSessionDrawer();
}

const LOCK_ICON_PATHS = [
  "M7 11V7a5 5 0 0 1 10 0v4",
  "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z"
];

const PLUGIN_ICON_PATHS = {
  // Agent 通用工具
  "tool-shell": ["M4 17 10 11 4 5", "M12 19h8"],
  "tool-files-read": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M16 13H8", "M16 17H8"],
  "tool-files-edit": ["M12 20h9", "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"],
  "tool-files-write": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6", "M12 18v-6", "M9 15h6"],
  "tool-files-delete": ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
  "tool-code-search": ["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "m21 21-4.35-4.35"],
  "tool-lsp": ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  "tool-document": ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z", "M14 2v6h6"],
  "tool-web": ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z", "M2 12h20", "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"],
  "tool-git": ["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z", "M18 9a9 9 0 0 1-9 9"],
  "tool-github": ["M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"],
  "agent-skills": ["M4 19.5A2.5 2.5 0 0 1 6.5 17H20", "M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"],
  "agent-memory": ["M12 5a9 3 0 1 0 0 6 9 3 0 1 0 0-6Z", "M3 5v14a9 3 0 0 0 18 0V5", "M3 12a9 3 0 0 0 18 0"],
  "tool-question": ["M12 17h.01", "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3", "M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z"],
  "subagent": ["M12 8V4H8", "M4 8h16v12H4z", "M9 14h.01", "M15 14h.01"],
  "subagent-external": ["M12 8V4H8", "M4 8h16v12H4z", "m14 14 4 4"],
  "mcp-client": ["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v4a6 6 0 0 1-12 0V8Z"],
  // 核心插件
  "agent-loop": ["M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8", "M21 3v5h-5"],
  "agent-instructions": ["M4 6h16", "M4 12h10", "M4 18h14"],
  "model-manager": ["m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"],
  "model-mock": ["m12 3-1.9 5.8L3 12l5.8 1.9L12 21l1.9-5.8L21 12l-5.8-1.9Z"],
  "mode-manager": ["M4 21v-7", "M4 10V3", "M12 21v-9", "M12 8V3", "M20 21v-5", "M20 12V3"],
  "policy-mode": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "policy-local": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "policy-readonly": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"],
  "tools": ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"],
  "sandbox-local": ["M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"],
  "context-basic": ["M22 12h-4l-3 9L9 3l-3 9H2"],
  "compaction-basic": ["M4 14h6v6", "M20 10h-6V4", "m14 10 7-7", "m3 21 7-7"],
  "storage-jsonl": ["M12 5a9 3 0 1 0 0 6 9 3 0 1 0 0-6Z", "M3 5v14a9 3 0 0 0 18 0V5"],
  "session-memory": ["M12 5a9 3 0 1 0 0 6 9 3 0 1 0 0-6Z", "M3 5v14a9 3 0 0 0 18 0V5"],
  "session-manager": ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"],
  "task-plan": ["M9 11l3 3L22 4", "M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"],
  "loop-guard": ["M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z", "M12 8v4", "M12 16h.01"],
  "plugin-manager": ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M14 14h7v7h-7z", "M3 14h7v7H3z"],
  "web-ui": ["M3 3h18v18H3z", "M3 9h18", "M9 21V9"],
  // 系统与扩展
  "commands": ["M4 17 10 11 4 5", "M12 19h8"],
  "hooks": ["M13 2 3 14h9l-1 8 10-12h-9l1-8Z"],
  "trajectory": ["M22 12h-4l-3 9L9 3l-3 9H2"],
  "updater": ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "m7 10 5 5 5-5", "M12 15V3"]
};

const DEFAULT_ICON_BY_CAT = {
  tools: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z"],
  core: ["M12 2v4", "M12 18v4", "m4.93 4.93 2.83 2.83", "m16.24 16.24 2.83 2.83", "M2 12h4", "M18 12h4"],
  other: ["M3 3h7v7H3z", "M14 3h7v7h-7z", "M14 14h7v7h-7z", "M3 14h7v7H3z"]
};

function resolvePluginIconPaths(p, cat) {
  if (Array.isArray(p?.icon) && p.icon.length > 0 && p.icon.every((d) => typeof d === "string" && d.trim() !== "")) {
    return p.icon;
  }
  return PLUGIN_ICON_PATHS[p.id] || DEFAULT_ICON_BY_CAT[cat] || DEFAULT_ICON_BY_CAT.other;
}

let expandedCatalogToolName = null;

const PLUGIN_FRIENDLY_META = {
  // 核心插件
  "agent-loop": { title: "Agent 循环", desc: "控制多步工具调用、预算收尾与上下文流转", color: "#a855f7", cat: "core" },
  "agent-instructions": { title: "动态指令注入", desc: "按阶段与规则向模型动态提供系统指令", color: "#8b5cf6", cat: "core" },
  "model-manager": { title: "统一模型管理器", desc: "管理服务商、API 密钥、思考强度与模型热切换", color: "#a78bfa", cat: "core" },
  "model-mock": { title: "离线模拟模型", desc: "无凭据或测试场景下的本地 Mock 回复适配器", color: "#94a3b8", cat: "core" },
  "mode-manager": { title: "运行模式管理", desc: "管理 Build 读写模式与 Plan 只读规划模式切换", color: "#7c3aed", cat: "core" },
  "policy-mode": { title: "权限与审批策略", desc: "管控读写权限档位、保护路径与操作审批边界", color: "#f59e0b", cat: "core" },
  "policy-local": { title: "本地权限策略", desc: "为本地工作区提供基础安全执行边界", color: "#f59e0b", cat: "core" },
  "policy-readonly": { title: "只读安全策略", desc: "严格拦截所有写入与命令执行的只读策略", color: "#f59e0b", cat: "core" },
  "tools": { title: "工具执行流水线", desc: "统一负责工具注册、参数修复校验、超时与脱敏", color: "#6366f1", cat: "core" },
  "sandbox-local": { title: "本地执行沙箱", desc: "提供受工作区与环境变量隔离的本地命令沙箱", color: "#64748b", cat: "core" },
  "context-basic": { title: "上下文预算裁剪", desc: "按模型窗口动态投影历史消息并提升缓存命中率", color: "#8b5cf6", cat: "core" },
  "compaction-basic": { title: "上下文自动压缩", desc: "长对话达到阈值时自动摘要压缩早期历史", color: "#8b5cf6", cat: "core" },
  "context-nested-rules": { title: "嵌套规则加载", desc: "按子目录自动加载就近 AGENTS/GEMINI 规则", color: "#8b5cf6", cat: "core" },
  "storage-jsonl": { title: "JSONL 会话存储", desc: "本地持久化对话记录、崩溃恢复与增量追加", color: "#64748b", cat: "core" },
  "session-memory": { title: "内存会话存储", desc: "轻量化非持久化内存会话后端", color: "#64748b", cat: "core" },
  "session-manager": { title: "会话管理", desc: "支持会话列表、搜索、分叉、导出与删除", color: "#6366f1", cat: "core" },
  "task-plan": { title: "任务规划与变更追踪", desc: "维护结构化步骤清单、文件 Diff 台账与 /undo 快照", color: "#3b82f6", cat: "core" },
  "loop-guard": { title: "重复调用循环守卫", desc: "检测连续相同参数工具调用并注入纠偏提醒", color: "#eab308", cat: "core" },
  "plugin-manager": { title: "插件管理器", desc: "支持插件发现、热重载、动态开关与状态持久化", color: "#a855f7", cat: "core" },
  "web-ui": { title: "桌面与 Web 控制面", desc: "提供本地 HTTP/SSE 接口与桌面工作台界面", color: "#a78bfa", cat: "core" },
  "cli-tui": { title: "全屏终端界面 (TUI)", desc: "提供交互式终端工作台、快捷键与弹窗渲染", color: "#6366f1", cat: "core" },
  "cli": { title: "基础 CLI 交互", desc: "提供简洁的命令行问答交互入口", color: "#64748b", cat: "core" },
  "dialog-selector": { title: "弹窗选择服务", desc: "为终端命令提供可搜索的交互式模态弹窗", color: "#6366f1", cat: "core" },
  "approval-tui": { title: "终端审批交互", desc: "在终端中渲染文件修改与命令执行审批确认", color: "#f59e0b", cat: "core" },
  "approval-deny": { title: "默认拒绝审批", desc: "无人值守场景下自动拒绝需人工确认的操作", color: "#ef4444", cat: "core" },
  // 内置工具
  "tool-shell": { title: "终端命令", desc: "在受控沙箱内执行本地 Shell / PowerShell 与后台任务", color: "#64748b", cat: "tools" },
  "tool-files-read": { title: "文件与图片读取", desc: "安全读取源码、目录、哈希比对与多模态图片", color: "#10b981", cat: "tools" },
  "tool-files-edit": { title: "文件精准编辑", desc: "对已有文件执行单点/批量差分替换与缩进容错", color: "#10b981", cat: "tools" },
  "tool-files-write": { title: "文件创建与写入", desc: "原子写入、目录创建及安全复制/移动文件", color: "#10b981", cat: "tools" },
  "tool-files-delete": { title: "文件安全删除", desc: "受审批保护的结构化文件与目录删除能力", color: "#ef4444", cat: "tools" },
  "tool-code-search": { title: "代码检索 (Glob/Grep)", desc: "按修改时间检索文件并支持上下文行正则搜索", color: "#8b5cf6", cat: "tools" },
  "tool-lsp": { title: "代码语言服务 (LSP)", desc: "提供类型诊断、跳转定义、引用查找与悬停提示", color: "#6366f1", cat: "tools" },
  "tool-document": { title: "文档解析与生成", desc: "读取、导出与转换 PDF、Word、Excel、PPT 文档", color: "#f59e0b", cat: "tools" },
  "tool-web": { title: "网页搜索与抓取", desc: "多引擎降级检索、并发融合、安全抓取与页内检索", color: "#06b6d4", cat: "tools" },
  "tool-git": { title: "Git 工作流", desc: "安全只读查询与受控提交、暂存及工作树管理", color: "#f97316", cat: "tools" },
  "tool-github": { title: "GitHub 协作", desc: "检索仓库/代码、查看与创建 Issue/PR 及评论", color: "#38bdf8", cat: "tools" },
  "agent-skills": { title: "技能包 (SKILL.md)", desc: "按需发现与加载标准 SKILL.md 技能指令和资料", color: "#a855f7", cat: "tools" },
  "agent-memory": { title: "持久化记忆", desc: "跨会话保存与检索项目事实、偏好和关键决策", color: "#14b8a6", cat: "tools" },
  "tool-question": { title: "交互式提问", desc: "需求不明确时向用户发起结构化选项确认", color: "#ec4899", cat: "tools" },
  "subagent": { title: "子智能体", desc: "派发独立上下文子代理并发执行调研或审核任务", color: "#3b82f6", cat: "tools" },
  "subagent-external": { title: "外部子智能体适配", desc: "桥接外部 CLI 智能体后端协同执行子任务", color: "#3b82f6", cat: "tools" },
  "task-clarifier": { title: "提问引导", desc: "在高价值关键条件缺失时进行一次集中澄清并生成任务简报", color: "#ec4899", cat: "other" },
  "agent-teams": { title: "团队编排", desc: "基于 SubagentService 的轻量 DAG 团队编排与并行调度", color: "#3b82f6", cat: "tools" },
  "mcp-client": { title: "MCP 协议客户端", desc: "连接外部 MCP 工具服务器、资源与提示模板", color: "#0ea5e9", cat: "tools" },
  // 其他分类
  "commands": { title: "斜杠命令注册中心", desc: "统一管理 /help、/models、/plugins 等交互命令", color: "#64748b", cat: "other" },
  "hooks": { title: "生命周期钩子", desc: "支持 PreToolUse / PostToolUse / TurnEnd 外部脚本", color: "#f97316", cat: "other" },
  "trajectory": { title: "执行轨迹记录", desc: "采集每回合步骤、耗时、策略决策与 Token 消耗", color: "#06b6d4", cat: "other" },
  "updater": { title: "版本更新", desc: "检查并安装新版本", color: "#64748b", cat: "other" }
};

const BUILTIN_PLUGIN_CAT_MAP = Object.fromEntries(
  Object.entries(PLUGIN_FRIENDLY_META).map(([id, meta]) => [id, meta.cat])
);

function resolvePluginDisplay(p, catMeta) {
  const meta = PLUGIN_FRIENDLY_META[p.id];
  const cat = catMeta?.id || meta?.cat || "other";
  const title = (typeof p.displayName === "string" && p.displayName.trim()) || meta?.title || p.id;
  const fallbackDesc = p.modulePath ? `模块 · ${p.modulePath}` : `v${p.version || "1.0.0"}`;
  const desc = (typeof p.description === "string" && p.description.trim()) || meta?.desc || fallbackDesc;
  const color = sanitizeAccentColor(p.color) || meta?.color || catMeta?.color || "#8b5cf6";
  return { title, desc, color, cat };
}

export async function openPluginsPage(tab = "all") {
  pluginsViewOpen = true;
  pluginsActiveTab = tab === "local" ? "other" : tab;
  hooks.onClosePopups();

  document.querySelectorAll(".plugins-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-plugins-tab") === pluginsActiveTab);
  });
  hooks.onSyncViewMode();
  await hooks.onRefreshPlugins();
  renderPluginsPage();
}

export function openAddPluginGuideModal() {
  const stateDir = state.brand?.stateDir || ".lincode";
  state.modalStack = [];
  state.modal = {
    title: "添加插件",
    size: "medium",
    items: [
      {
        id: "local-dir",
        label: `本地插件目录 (${stateDir}/plugins/)`,
        description: "放入插件文件后点击刷新"
      },
      {
        id: "npm-pkg",
        label: "独立 npm 插件包",
        description: "在配置中声明 packageName"
      }
    ],
    onSelect: () => closeModal()
  };
  state.modalSelectedIdx = 0;
  renderModal();
}

export function renderPluginsPage() {
  updatePluginsBackButton();
  const body = $("plugins-page-body");
  if (!body) return;
  body.replaceChildren();

  const kw = ($("plugins-search-input")?.value ?? "").trim().toLowerCase();
  const allPlugins = state.plugins ?? [];
  const allPanels = Array.isArray(state.panels) ? state.panels : [];

  const categories = buildPluginCategories(allPlugins, state.pluginCatalog, BUILTIN_PLUGIN_CAT_MAP);
  const catalogTools = state.pluginTools ?? [];
  const hasToolCatalog = catalogTools.length > 0;
  const validTabs = new Set(["all", ...categories.map((c) => c.id), ...(hasToolCatalog ? ["tool-catalog"] : [])]);
  if (!validTabs.has(pluginsActiveTab)) {
    pluginsActiveTab = "all";
  }

  const tabsEl = $("plugins-tabs");
  if (tabsEl) {
    const tabBtns = [];
    const makeTab = (id, label, extraClass = "") => {
      const btn = el("button", `plugins-tab${extraClass}${id === pluginsActiveTab ? " active" : ""}`, label);
      btn.type = "button";
      btn.setAttribute("data-plugins-tab", id);
      return btn;
    };
    tabBtns.push(makeTab("all", `全部 (${allPlugins.length})`));
    for (const cat of categories) {
      tabBtns.push(makeTab(cat.id, `${cat.label} (${cat.plugins.length})`));
    }
    if (hasToolCatalog) {
      const catalogTitle = state.pluginCatalog?.toolCatalogTitle || "工具目录";
      tabBtns.push(makeTab("tool-catalog", `${catalogTitle} (${catalogTools.length})`, " is-catalog"));
    }
    tabsEl.replaceChildren(...tabBtns);
  }

  const matchesSearch = (p, catMeta) => {
    if (!kw) return true;
    const disp = resolvePluginDisplay(p, catMeta);
    const hay = [p.id, disp.title, disp.desc, catMeta?.label, catMeta?.title, ...(p.tools ?? [])].join(" ").toLowerCase();
    return hay.includes(kw);
  };

  const renderToolCatalogView = () => {
    const sections = buildToolCatalogSections(catalogTools, kw, state.pluginCatalog?.toolCatalogStages);
    let count = 0;
    for (const stage of sections) {
      const sec = el("div", "plugins-section");
      const head = el("div", "plugins-sec-head");
      const headLeft = el("div", "plugins-sec-head-left");
      const dot = el("span", "plugins-cat-dot");
      dot.style.background = stage.color;
      headLeft.append(
        dot,
        el("span", "plugins-sec-title", stage.title),
        el("span", "plugins-sec-count", String(stage.tools.length))
      );
      head.append(headLeft);
      sec.append(head);

      const grid = el("div", "plugins-card-grid");
      for (const tool of stage.tools) {
        const isExpanded = expandedCatalogToolName === tool.name;
        const card = el("div", `catalog-tool-card${isExpanded ? " expanded" : ""}`);
        const top = el("div", "catalog-tool-card-top");
        top.append(
          el("span", "catalog-tool-card-title", tool.summary || tool.name),
          el("span", "catalog-tool-card-group", tool.groupLabel)
        );
        const nameLine = el("div", "catalog-tool-card-name", tool.name);
        card.append(top, nameLine);
        if (isExpanded && tool.description) {
          card.append(el("div", "catalog-tool-card-desc", tool.description));
        }
        card.addEventListener("click", () => {
          expandedCatalogToolName = isExpanded ? null : tool.name;
          renderPluginsPage();
        });
        grid.append(card);
        count++;
      }
      sec.append(grid);
      body.append(sec);
    }
    return count;
  };

  const renderSection = (catMeta) => {
    const filteredItems = catMeta.plugins
      .filter((p) => matchesSearch(p, catMeta))
      .sort((a, b) => Number(Boolean(a.protected)) - Number(Boolean(b.protected)));
    if (filteredItems.length === 0) return 0;

    const sec = el("div", `plugins-section cat-${catMeta.id}`);
    const head = el("div", "plugins-sec-head");
    const headLeft = el("div", "plugins-sec-head-left");
    const dot = el("span", "plugins-cat-dot");
    dot.style.background = catMeta.color;
    headLeft.append(
      dot,
      el("span", "plugins-sec-title", catMeta.title),
      el("span", "plugins-sec-count", String(filteredItems.length))
    );
    head.append(headLeft);
    sec.append(head);

    const grid = el("div", "plugins-card-grid");
    for (const p of filteredItems) {
      const disp = resolvePluginDisplay(p, catMeta);
      const isExpanded = expandedPluginId === p.id;
      const isDisabled = !p.protected && !p.enabled;
      const card = el("div", `plugin-card${isExpanded ? " expanded" : ""}${isDisabled ? " is-disabled" : ""}`);

      const row = el("div", "plugin-card-row");
      const iconBox = el("div", "plugin-icon-box");
      iconBox.style.setProperty("--plugin-color", disp.color);
      iconBox.append(makeSvgPaths(resolvePluginIconPaths(p, catMeta.id), 16));

      const info = el("div", "plugin-card-info");
      const titleLine = el("div", "plugin-card-title-line");
      titleLine.append(
        el("span", "plugin-card-title", disp.title),
        el("span", "plugin-badge-ver", `v${p.version || "1.0.0"}`)
      );
      if (Array.isArray(p.tools) && p.tools.length > 0) {
        titleLine.append(el("span", "plugin-badge-count", `${p.tools.length} 工具`));
      }
      const errText = p.error || p.loadError;
      if (errText) titleLine.append(el("span", "plugin-badge-err", "异常"));
      info.append(titleLine, el("div", "plugin-card-desc", errText || disp.desc));

      const right = el("div", "plugin-card-right");
      if (!p.protected) {
        const sw = el("button", `plugin-switch${p.enabled ? " on" : ""}`);
        sw.type = "button";
        sw.setAttribute("role", "switch");
        sw.setAttribute("aria-checked", p.enabled ? "true" : "false");
        sw.title = p.enabled ? "点击禁用" : "点击启用";
        sw.append(el("span", "plugin-switch-thumb"));
        sw.addEventListener("click", async (ev) => {
          ev.stopPropagation();
          try {
            await post(`/api/plugins/${encodeURIComponent(p.id)}/toggle`, { enabled: !p.enabled });
            showToast(`${disp.title} 已${!p.enabled ? "启用" : "禁用"}`);
            await hooks.onRefreshPlugins();
            await hooks.onRefreshState();
            renderPluginsPage();
          } catch (err) {
            showToast(`切换失败: ${err?.message || err}`, "error");
          }
        });
        right.append(sw);
      } else {
        const lock = el("span", "plugin-lock-icon");
        lock.title = "核心底座（受保护）";
        lock.append(makeSvgPaths(LOCK_ICON_PATHS, 14));
        right.append(lock);
      }

      row.append(iconBox, info, right);
      row.addEventListener("click", () => {
        expandedPluginId = isExpanded ? null : p.id;
        renderPluginsPage();
      });
      card.append(row);

      if (isExpanded) {
        const detail = el("div", "plugin-card-detail");
        const metaRow = el("div", "plugin-detail-meta");
        metaRow.append(
          el("span", "", `ID: ${p.id}`),
          el("span", "", `版本: v${p.version || "1.0.0"}`),
          el("span", "", `来源: ${p.source || "builtin"}`),
          el("span", "", `状态: ${p.state || (p.enabled ? "active" : "disabled")}`)
        );
        if (p.modulePath) {
          metaRow.append(el("span", "plugin-detail-path", `路径: ${p.modulePath}`));
        }
        detail.append(metaRow);

        const pluginPanels = allPanels.filter((panel) => panel.pluginId === p.id);
        if (pluginPanels.length > 0) {
          const panelWrap = el("div", "plugin-detail-tools");
          panelWrap.append(el("span", "plugin-detail-label", "工作台面板："));
          for (const panel of pluginPanels) {
            panelWrap.append(el("span", "plugin-tool-tag", panel.title || panel.id));
          }
          detail.append(panelWrap);
        }

        if (Array.isArray(p.provides) && p.provides.length > 0) {
          const pWrap = el("div", "plugin-detail-tools");
          pWrap.append(el("span", "plugin-detail-label", "提供服务："));
          for (const sName of p.provides) {
            pWrap.append(el("span", "plugin-tool-tag", sName));
          }
          detail.append(pWrap);
        }

        if (Array.isArray(p.tools) && p.tools.length > 0) {
          const tWrap = el("div", "plugin-detail-tools");
          tWrap.append(el("span", "plugin-detail-label", "提供工具："));
          for (const tName of p.tools) {
            tWrap.append(el("span", "plugin-tool-tag", tName));
          }
          detail.append(tWrap);
        }

        const acts = el("div", "plugin-detail-actions");
        if (!p.protected && p.enabled) {
          const reloadBtn = el("button", "ui-btn small", "热重载");
          reloadBtn.type = "button";
          reloadBtn.addEventListener("click", async () => {
            try {
              await post(`/api/plugins/${encodeURIComponent(p.id)}/reload`, {});
              showToast(`已热重载 ${disp.title}`);
              await hooks.onRefreshPlugins();
              renderPluginsPage();
            } catch (err) {
              showToast(`热重载失败: ${err?.message || err}`, "error");
            }
          });
          acts.append(reloadBtn);
        }
        if (acts.childElementCount > 0) detail.append(acts);
        card.append(detail);
      }

      grid.append(card);
    }
    sec.append(grid);
    body.append(sec);
    return filteredItems.length;
  };

  let renderedCount = 0;
  if (pluginsActiveTab === "tool-catalog") {
    renderedCount = renderToolCatalogView();
  } else {
    for (const cat of categories) {
      if (pluginsActiveTab === "all" || pluginsActiveTab === cat.id) {
        renderedCount += renderSection(cat);
      }
    }
  }

  if (renderedCount === 0) {
    body.append(el("div", "settings-empty", kw ? "没有匹配的插件或工具" : "当前分类下暂无插件"));
  }
}
